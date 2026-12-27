import { DurableObject } from "cloudflare:workers";
import { makeEnvelope, type PlannedStep, type VestaEnvelope } from "./protocol";
import {
  decideNextStepWithFailover,
  listConfiguredProviders,
  type ChatTurn,
  type RouterEnv,
  type StepObservation,
} from "./router";

export interface Env extends RouterEnv {
  VESTA_SESSION: DurableObjectNamespace<VestaSessionDO>;
  VESTA_PAIRING_TOKEN: string;
}

interface SocketMeta {
  authenticated: boolean;
  deviceId: string;
  supportsClosedLoop: boolean;
}

interface ActiveTask {
  taskId: string;
  command: string;
  stepCount: number;
  pendingStep: PlannedStep | null;
  awaitingApprovalId: string | null;
  observations: StepObservation[];
  startedAt: number;
}

const MAX_STEPS = 16;

function timingSafeEqualStr(a: string, b: string): boolean {
  const enc = new TextEncoder();
  const ab = enc.encode(a);
  const bb = enc.encode(b);
  if (ab.length !== bb.length) return false;
  let diff = 0;
  for (let i = 0; i < ab.length; i++) diff |= ab[i] ^ bb[i];
  return diff === 0;
}

function isSafePublicUrl(rawUrl: string): boolean {
  try {
    const u = new URL(rawUrl);
    if (u.protocol !== "https:" && u.protocol !== "http:") return false;
    const h = u.hostname.toLowerCase();
    if (h === "localhost" || h.endsWith(".local") || h.endsWith(".internal")) return false;
    if (/^(127\.|10\.|0\.|169\.254\.|192\.168\.)/.test(h)) return false;
    if (/^172\.(1[6-9]|2\d|3[01])\./.test(h)) return false;
    if (h.startsWith("[") || h.includes(":")) return false;
    return true;
  } catch {
    return false;
  }
}

async function runEdgeWebSearch(query: string, tavilyKey?: string): Promise<{ ok: boolean; detail: string }> {
  const q = query.trim();
  if (!q) return { ok: false, detail: "Empty search query." };

  if (tavilyKey) {
    try {
      const res = await fetch("https://api.tavily.com/search", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ api_key: tavilyKey, query: q, max_results: 5 }),
      });
      if (res.ok) {
        const data = (await res.json()) as {
          results?: Array<{ title?: string; url?: string; content?: string }>;
        };
        const out = (data.results ?? [])
          .map((r, i) => `${i + 1}. ${r.title} (${r.url})\n${(r.content ?? "").slice(0, 260)}`)
          .join("\n\n");
        if (out) return { ok: true, detail: out.slice(0, 4_500) };
      }
    } catch {
      // Fall through to zero-key search
    }
  }

  try {
    const res = await fetch(`https://html.duckduckgo.com/html/?q=${encodeURIComponent(q)}`, {
      headers: { "User-Agent": "Mozilla/5.0 (Linux; Android 15) VESTA-NECTRRA/0.4" },
    });
    if (res.ok) {
      const html = await res.text();
      const matches = [...html.matchAll(/class="result__a"[^>]*href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/gi)].slice(0, 5);
      if (matches.length > 0) {
        const out = matches
          .map((m, i) => `${i + 1}. ${m[2].replace(/<[^>]+>/g, "").trim()} -> ${m[1].replace(/&amp;/g, "&")}`)
          .join("\n");
        return { ok: true, detail: out.slice(0, 4_000) };
      }
    }
  } catch {
    // Fall through to Wikipedia OpenSearch
  }

  try {
    const res = await fetch(
      `https://en.wikipedia.org/w/api.php?action=opensearch&search=${encodeURIComponent(q)}&limit=5&namespace=0&format=json`,
      { headers: { "User-Agent": "VESTA-NECTRRA/0.4" } }
    );
    if (res.ok) {
      const data = (await res.json()) as [string, string[], string[], string[]];
      const lines = (data[1] ?? []).map((title, i) => `${i + 1}. ${title} — ${data[2]?.[i] ?? ""} (${data[3]?.[i] ?? ""})`);
      if (lines.length > 0) return { ok: true, detail: lines.join("\n").slice(0, 4_000) };
    }
  } catch {
    // Final honest message below
  }

  return {
    ok: false,
    detail: "Live search was blocked from edge IP. Add optional free TAVILY_API_KEY secret in Cloudflare or open the search in Chrome.",
  };
}

async function runEdgeWebFetch(urlStr: string): Promise<{ ok: boolean; detail: string }> {
  if (!isSafePublicUrl(urlStr)) {
    return { ok: false, detail: "Blocked non-public or invalid URL." };
  }
  const res = await fetch(urlStr, {
    redirect: "manual",
    headers: { "User-Agent": "VESTA-NECTRRA/0.4 (+personal-agent)" },
  });
  if (res.status >= 300 && res.status < 400) {
    const loc = res.headers.get("location");
    if (!loc) return { ok: false, detail: `Redirect ${res.status} without location.` };
    const nextUrl = new URL(loc, urlStr).toString();
    if (!isSafePublicUrl(nextUrl)) return { ok: false, detail: "Blocked redirect to non-public URL." };
    const r2 = await fetch(nextUrl, {
      redirect: "manual",
      headers: { "User-Agent": "VESTA-NECTRRA/0.4 (+personal-agent)" },
    });
    const text = (await r2.text())
      .replace(/<script[\s\S]*?<\/script>/gi, " ")
      .replace(/<style[\s\S]*?<\/style>/gi, " ")
      .replace(/<[^>]+>/g, " ")
      .replace(/\s+/g, " ")
      .trim();
    return { ok: r2.ok, detail: `HTTP ${r2.status} (${nextUrl}): ${text.slice(0, 5_000)}` };
  }
  const raw = await res.text();
  const clean = raw
    .replace(/<script[\s\S]*?<\/script>/gi, " ")
    .replace(/<style[\s\S]*?<\/style>/gi, " ")
    .replace(/<[^>]+>/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  return { ok: res.ok, detail: `HTTP ${res.status}: ${clean.slice(0, 5_000)}` };
}

async function runEdgeGitHubApi(
  params: Record<string, unknown>,
  token?: string
): Promise<{ ok: boolean; detail: string }> {
  const method = String(params.method ?? "GET").toUpperCase();
  const path = String(params.path ?? "");
  if (!/^\/(repos|user|search)\//.test(path) && path !== "/user") {
    return { ok: false, detail: "Only /user, /repos/*, and /search/* GitHub paths are allowed." };
  }
  if (method !== "GET" && !token) {
    return { ok: false, detail: "Add GITHUB_TOKEN secret in Cloudflare for write actions on GitHub." };
  }
  const headers: Record<string, string> = {
    Accept: "application/vnd.github+json",
    "User-Agent": "VESTA-NECTRRA/0.4",
    "X-GitHub-Api-Version": "2022-11-28",
  };
  if (token) headers.Authorization = `Bearer ${token}`;
  if (params.body && method !== "GET") headers["Content-Type"] = "application/json";

  const res = await fetch(`https://api.github.com${path}`, {
    method,
    headers,
    body: params.body && method !== "GET" ? JSON.stringify(params.body) : undefined,
  });
  const text = await res.text();
  return { ok: res.ok, detail: `GitHub HTTP ${res.status}: ${text.slice(0, 5_500)}` };
}

export class VestaSessionDO extends DurableObject<Env> {
  private activeAbort: AbortController | null = null;
  private latestUiContext = "";
  // Held transiently in memory ONLY — never written to SQLite audit_log or observations
  private pendingScreenImage: string | null = null;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.ctx.storage.sql.exec(`
      CREATE TABLE IF NOT EXISTS audit_log (
        id TEXT PRIMARY KEY,
        created_at INTEGER NOT NULL,
        event_type TEXT NOT NULL,
        risk_tier INTEGER NOT NULL,
        summary TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS kv (
        k TEXT PRIMARY KEY,
        v TEXT NOT NULL
      );
    `);
  }

  private getKv<T>(key: string, fallback: T): T {
    const rows = this.ctx.storage.sql.exec("SELECT v FROM kv WHERE k = ?", key).toArray();
    const row = rows[0] as { v?: string } | undefined;
    if (!row?.v) return fallback;
    try {
      return JSON.parse(row.v) as T;
    } catch {
      return fallback;
    }
  }

  private setKv(key: string, value: unknown): void {
    if (value === null) {
      this.ctx.storage.sql.exec("DELETE FROM kv WHERE k = ?", key);
      return;
    }
    this.ctx.storage.sql.exec("INSERT OR REPLACE INTO kv (k, v) VALUES (?, ?)", key, JSON.stringify(value));
  }

  private pushHistory(role: "user" | "vesta", text: string): void {
    const hist = this.getKv<ChatTurn[]>("history", []);
    hist.push({ role, text: text.slice(0, 400) });
    this.setKv("history", hist.slice(-10));
  }

  private logAudit(eventType: string, riskTier: number, summary: string): void {
    this.ctx.storage.sql.exec(
      "INSERT INTO audit_log (id, created_at, event_type, risk_tier, summary) VALUES (?, ?, ?, ?, ?)",
      crypto.randomUUID(),
      Date.now(),
      eventType,
      riskTier,
      summary.slice(0, 400)
    );
  }

  private send(ws: WebSocket, msg: VestaEnvelope): void {
    try {
      ws.send(JSON.stringify(msg));
    } catch {
      // Closed socket
    }
  }

  async fetch(request: Request): Promise<Response> {
    if (request.headers.get("Upgrade")?.toLowerCase() !== "websocket") {
      return new Response("Expected WebSocket Upgrade", { status: 426 });
    }
    const pair = new WebSocketPair();
    const [client, server] = Object.values(pair);
    this.ctx.acceptWebSocket(server);
    server.serializeAttachment({
      authenticated: false,
      deviceId: "",
      supportsClosedLoop: false,
    } satisfies SocketMeta);
    return new Response(null, { status: 101, webSocket: client });
  }

  async webSocketMessage(ws: WebSocket, message: string | ArrayBuffer): Promise<void> {
    const raw = typeof message === "string" ? message : new TextDecoder().decode(message);
    let envelope: VestaEnvelope<Record<string, unknown>>;
    try {
      envelope = JSON.parse(raw) as VestaEnvelope<Record<string, unknown>>;
    } catch {
      this.send(ws, makeEnvelope("ERROR", { code: "BAD_JSON", message: "Invalid JSON envelope" }));
      return;
    }

    const meta = (ws.deserializeAttachment() as SocketMeta | null) ?? {
      authenticated: false,
      deviceId: "",
      supportsClosedLoop: false,
    };

    if (envelope.type === "AUTH") {
      const token = String(envelope.payload?.token ?? "");
      const deviceId = String(envelope.payload?.deviceId ?? "android-primary");
      const supportsClosedLoop = Boolean(envelope.payload?.supportsClosedLoop);
      const expected = this.env.VESTA_PAIRING_TOKEN ?? "";

      if (!expected || !timingSafeEqualStr(token, expected)) {
        this.logAudit("AUTH_FAILED", 2, `Rejected pairing attempt from ${deviceId}`);
        this.send(ws, makeEnvelope("ERROR", { code: "UNAUTHORIZED", message: "Invalid pairing token" }));
        ws.close(1008, "Unauthorized");
        return;
      }

      ws.serializeAttachment({ authenticated: true, deviceId, supportsClosedLoop } satisfies SocketMeta);
      const providers = listConfiguredProviders(this.env);
      this.logAudit("AUTH_OK", 0, `Paired ${deviceId} (closedLoop=${supportsClosedLoop})`);
      this.send(
        ws,
        makeEnvelope("READY", {
          server: "vesta-core-edge",
          version: "0.4.0",
          activeTier: providers.length ? "T1" : "T0",
          providers: providers.length ? providers : ["local-reflex"],
        })
      );
      return;
    }

    if (!meta.authenticated) {
      this.send(ws, makeEnvelope("ERROR", { code: "AUTH_REQUIRED", message: "Send AUTH first" }));
      return;
    }

    if (envelope.type === "KILL_SWITCH") {
      this.activeAbort?.abort("kill_switch");
      this.activeAbort = null;
      this.pendingScreenImage = null;
      this.setKv("active_task", null);
      this.logAudit("KILL_SWITCH", 1, "Emergency stop triggered");
      this.send(ws, makeEnvelope("STATE_UPDATE", { state: "STOPPED", reason: "kill_switch", spokenText: "Stopped." }));
      return;
    }

    if (envelope.type === "INTERRUPT") {
      this.activeAbort?.abort("interrupt");
      this.activeAbort = null;
      this.pendingScreenImage = null;
      this.setKv("active_task", null);
      this.logAudit("INTERRUPT", 0, String(envelope.payload?.note ?? "User interrupted"));
      this.send(ws, makeEnvelope("STATE_UPDATE", { state: "LISTENING", reason: "user_interrupt", spokenText: "Listening." }));
      return;
    }

    if (envelope.type === "UI_TREE_DIFF") {
      this.latestUiContext = String(envelope.payload?.screen ?? JSON.stringify(envelope.payload ?? {})).slice(0, 5_000);
      return;
    }

    if (envelope.type === "APPROVAL_DECISION") {
      const approvalId = String(envelope.payload?.approvalId ?? "");
      const approved = Boolean(envelope.payload?.approved);
      const task = this.getKv<ActiveTask | null>("active_task", null);
      if (!task || task.awaitingApprovalId !== approvalId || !task.pendingStep) return;

      const step = task.pendingStep;
      task.awaitingApprovalId = null;

      if (!approved) {
        this.pendingScreenImage = null;
        this.setKv("active_task", null);
        this.logAudit("APPROVAL_DENIED", 2, step.title);
        const msg = `Cancelled before Tier-2 action: ${step.title}.`;
        this.pushHistory("vesta", msg);
        this.send(ws, makeEnvelope("STATE_UPDATE", { state: "IDLE", spokenText: "Cancelled." }));
        this.send(
          ws,
          makeEnvelope("TASK_COMPLETE", {
            taskId: task.taskId,
            verified: false,
            summary: msg,
            spokenText: "Cancelled.",
            totalMs: Date.now() - task.startedAt,
          })
        );
        return;
      }

      this.logAudit("APPROVAL_GRANTED", 2, step.title);
      this.setKv("active_task", task);
      await this.executeOrDispatchStep(ws, task, step, true, meta.supportsClosedLoop);
      return;
    }

    if (envelope.type === "ACTION_RESULT") {
      const task = this.getKv<ActiveTask | null>("active_task", null);
      if (!task) return;
      const taskId = String(envelope.payload?.taskId ?? "");
      if (taskId && taskId !== task.taskId) return;

      const step = task.pendingStep;
      if (!step) return;

      const ok = Boolean(envelope.payload?.ok);
      const latencyMs = Number(envelope.payload?.latencyMs ?? 0);
      const detail = String(envelope.payload?.detail ?? "");
      const img = typeof envelope.payload?.imageBase64 === "string" ? envelope.payload.imageBase64 : "";

      if (step.action === "read_screen" && ok) {
        this.latestUiContext = detail.slice(0, 5_000);
      }
      if (step.action === "look_screen" && ok && img && img.length <= 450_000) {
        this.pendingScreenImage = img;
      } else {
        this.pendingScreenImage = null;
      }

      task.observations.push({
        stepId: step.stepId,
        title: step.title,
        driver: step.driver,
        action: step.action,
        ok,
        latencyMs,
        detail: detail.slice(0, 5_000),
      });
      task.pendingStep = null;
      task.stepCount += 1;
      this.setKv("active_task", task);

      this.send(
        ws,
        makeEnvelope("STEP_UPDATE", {
          taskId: task.taskId,
          stepId: step.stepId,
          phase: ok ? "VERIFIED" : "FAILED",
          title: step.title,
          driver: step.driver,
          riskTier: step.riskTier,
          latencyMs,
          detail: detail.slice(0, 360),
        })
      );

      await this.runLoopTick(ws, task, meta.supportsClosedLoop);
      return;
    }

    if (envelope.type === "USER_COMMAND") {
      const command = String(envelope.payload?.command ?? "").trim();
      if (!command) return;

      this.activeAbort?.abort("replaced");
      this.pendingScreenImage = null;
      const task: ActiveTask = {
        taskId: crypto.randomUUID(),
        command,
        stepCount: 0,
        pendingStep: null,
        awaitingApprovalId: null,
        observations: [],
        startedAt: Date.now(),
      };
      this.pushHistory("user", command);
      this.setKv("active_task", task);
      await this.runLoopTick(ws, task, meta.supportsClosedLoop);
    }
  }

  private async runLoopTick(ws: WebSocket, task: ActiveTask, supportsClosedLoop: boolean): Promise<void> {
    if (task.stepCount >= MAX_STEPS) {
      this.pendingScreenImage = null;
      this.setKv("active_task", null);
      const msg = "Reached the 16-step safety limit. Tell me if you want me to continue from here.";
      this.pushHistory("vesta", msg);
      this.send(ws, makeEnvelope("STATE_UPDATE", { state: "IDLE", taskId: task.taskId, spokenText: "Paused at step limit." }));
      this.send(
        ws,
        makeEnvelope("TASK_COMPLETE", {
          taskId: task.taskId,
          verified: false,
          summary: msg,
          spokenText: "Paused at step limit.",
          totalMs: Date.now() - task.startedAt,
        })
      );
      return;
    }

    const abort = new AbortController();
    this.activeAbort = abort;
    this.send(ws, makeEnvelope("STATE_UPDATE", { state: "PLANNING", taskId: task.taskId }));

    const imageForTurn = this.pendingScreenImage;
    // Clear immediately so screenshots are sent strictly for a single turn
    this.pendingScreenImage = null;

    try {
      const history = this.getKv<ChatTurn[]>("history", []);
      const decision = await decideNextStepWithFailover(
        task.command,
        history,
        task.observations,
        this.latestUiContext,
        task.stepCount,
        this.env,
        imageForTurn,
        abort.signal
      );
      if (abort.signal.aborted) return;

      this.logAudit("DECISION", 0, `[${decision.tier}/${decision.provider}:${decision.model}] ${decision.status}: ${decision.spokenText}`);

      if (decision.status === "done" || decision.status === "ask_user" || !decision.nextStep) {
        this.setKv("active_task", null);
        this.pushHistory("vesta", decision.finalAnswer);
        const allOk = task.observations.length === 0 || task.observations.every((o) => o.ok);
        this.send(
          ws,
          makeEnvelope("STEP_UPDATE", {
            taskId: task.taskId,
            stepId: `final_${task.stepCount}`,
            phase: "VERIFIED",
            title: decision.status === "ask_user" ? "Need your input" : "Completed",
            tier: decision.tier,
            provider: decision.provider,
            model: decision.model,
            latencyMs: decision.latencyMs,
            spokenText: decision.spokenText,
            detail: decision.finalAnswer,
          })
        );
        this.send(ws, makeEnvelope("STATE_UPDATE", { state: "IDLE", taskId: task.taskId, spokenText: decision.spokenText }));
        this.send(
          ws,
          makeEnvelope("TASK_COMPLETE", {
            taskId: task.taskId,
            verified: decision.status === "done" && allOk,
            summary: decision.finalAnswer,
            spokenText: decision.spokenText,
            totalMs: Date.now() - task.startedAt,
          })
        );
        return;
      }

      if (!supportsClosedLoop && decision.nextStep.driver !== "web" && decision.nextStep.driver !== "github" && decision.nextStep.riskTier < 2) {
        this.setKv("active_task", null);
        const msg = decision.finalAnswer || decision.spokenText;
        this.send(ws, makeEnvelope("STATE_UPDATE", { state: "IDLE", taskId: task.taskId }));
        this.send(ws, makeEnvelope("TASK_COMPLETE", { taskId: task.taskId, verified: true, summary: msg, spokenText: decision.spokenText, totalMs: Date.now() - task.startedAt }));
        return;
      }

      this.send(
        ws,
        makeEnvelope("STEP_UPDATE", {
          taskId: task.taskId,
          stepId: decision.nextStep.stepId,
          phase: "PLAN",
          title: decision.nextStep.title,
          driver: decision.nextStep.driver,
          tier: decision.tier,
          provider: decision.provider,
          model: decision.model,
          latencyMs: decision.latencyMs,
          spokenText: decision.spokenText,
          detail: decision.spokenText,
        })
      );

      await this.executeOrDispatchStep(ws, task, decision.nextStep, false, supportsClosedLoop);
    } catch (err) {
      if (abort.signal.aborted) return;
      this.setKv("active_task", null);
      this.send(ws, makeEnvelope("STATE_UPDATE", { state: "ERROR", taskId: task.taskId }));
      this.send(ws, makeEnvelope("ERROR", { code: "LOOP_FAILED", message: err instanceof Error ? err.message : String(err) }));
    } finally {
      if (this.activeAbort === abort) this.activeAbort = null;
    }
  }

  private async executeOrDispatchStep(
    ws: WebSocket,
    task: ActiveTask,
    step: PlannedStep,
    approved: boolean,
    supportsClosedLoop: boolean
  ): Promise<void> {
    task.pendingStep = step;
    this.setKv("active_task", task);

    if (step.riskTier === 2 && !approved) {
      const approvalId = crypto.randomUUID();
      task.awaitingApprovalId = approvalId;
      this.setKv("active_task", task);
      this.send(ws, makeEnvelope("STATE_UPDATE", { state: "AWAITING_APPROVAL", taskId: task.taskId, spokenText: `Approval needed: ${step.title}` }));
      this.send(
        ws,
        makeEnvelope("APPROVAL_REQUIRED", {
          approvalId,
          taskId: task.taskId,
          stepId: step.stepId,
          riskTier: 2,
          title: step.title,
          action: step.action,
          params: step.params,
          reason: "Consequential action requires your biometric confirmation.",
        })
      );
      return;
    }

    if (step.driver === "web" || step.driver === "github") {
      this.send(ws, makeEnvelope("STATE_UPDATE", { state: "ACTING", taskId: task.taskId }));
      const t0 = Date.now();
      let res: { ok: boolean; detail: string };
      try {
        if (step.driver === "web") {
          res =
            step.action === "web_search"
              ? await runEdgeWebSearch(String(step.params.query ?? ""), this.env.TAVILY_API_KEY)
              : await runEdgeWebFetch(String(step.params.url ?? ""));
        } else {
          res = await runEdgeGitHubApi(step.params, this.env.GITHUB_TOKEN);
        }
      } catch (err) {
        res = { ok: false, detail: err instanceof Error ? err.message : String(err) };
      }
      const latencyMs = Date.now() - t0;
      task.observations.push({
        stepId: step.stepId,
        title: step.title,
        driver: step.driver,
        action: step.action,
        ok: res.ok,
        latencyMs,
        detail: res.detail,
      });
      task.pendingStep = null;
      task.stepCount += 1;
      this.setKv("active_task", task);
      this.send(
        ws,
        makeEnvelope("STEP_UPDATE", {
          taskId: task.taskId,
          stepId: step.stepId,
          phase: res.ok ? "VERIFIED" : "FAILED",
          title: step.title,
          driver: step.driver,
          latencyMs,
          detail: res.detail.slice(0, 360),
        })
      );
      await this.runLoopTick(ws, task, supportsClosedLoop);
      return;
    }

    this.send(ws, makeEnvelope("STATE_UPDATE", { state: "ACTING", taskId: task.taskId }));
    this.send(
      ws,
      makeEnvelope("ACTION_REQUEST", {
        taskId: task.taskId,
        stepId: step.stepId,
        driver: step.driver,
        action: step.action,
        params: step.params,
        riskTier: step.riskTier,
        verifyHint: step.verifyHint,
      })
    );
  }

  async webSocketClose(): Promise<void> {
    this.activeAbort?.abort("ws_closed");
    this.activeAbort = null;
    this.pendingScreenImage = null;
  }
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);
    if (url.pathname === "/health") {
      const providers = listConfiguredProviders(env);
      return Response.json({
        ok: true,
        service: "vesta-core-edge",
        version: "0.4.0",
        providers: providers.length ? providers : ["local-reflex"],
        githubTokenConfigured: Boolean(env.GITHUB_TOKEN),
        tavilyConfigured: Boolean(env.TAVILY_API_KEY),
        timestamp: Date.now(),
      });
    }
    if (url.pathname === "/ws") {
      const sessionKey = url.searchParams.get("session") || "primary";
      return env.VESTA_SESSION.get(env.VESTA_SESSION.idFromName(sessionKey)).fetch(request);
    }
    return new Response("VESTA | NECTRRA Edge Orchestrator v0.4", { status: 200 });
  },
} satisfies ExportedHandler<Env>;
