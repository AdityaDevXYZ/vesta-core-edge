import { DurableObject } from "cloudflare:workers";
import { makeEnvelope, type PlannedStep, type VestaEnvelope } from "./protocol";
import {
  arbitrateInputWithFailover,
  chatWithFailover,
  decideNextStepWithFailover,
  listConfiguredProviders,
  prePlanTaskWithFailover,
  type ActiveSummary,
  type ChatTurn,
  type InterruptedContext,
  type MemoryItem,
  type PlaybookItem,
  type RouterEnv,
  type ScreenSnapshot,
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
  title: string;
  command: string;
  prePlanHint: string;
  stepCount: number;
  targetPackage: string;
  lastActivityAt: number;
  lastScreenHash: string;
  stuckCount: number;
  pendingStep: PlannedStep | null;
  awaitingApprovalId: string | null;
  succeededFingerprints: string[];
  failedFingerprints: string[];
  observations: StepObservation[];
  startedAt: number;
}

interface QueuedTask {
  taskId: string;
  title: string;
  command: string;
  prePlanHint: string;
  prePlanReady: boolean;
  createdAt: number;
}

interface ParallelTask {
  taskId: string;
  title: string;
  command: string;
  startedAt: number;
}

interface RecentCommand {
  id: string;
  norm: string;
  at: number;
}

const MAX_STEPS = 16;
const STALE_TASK_TTL_MS = 90_000;
const ACTION_DEADMAN_MS = 25_000;
const DUPLICATE_WINDOW_MS = 8_000;

const ALLOW_REPEAT_PATTERN =
  /\b(again|repeat|another|next|more|scroll|skip|volume|louder|quieter|softer|pause|play|resume|stop|wait|simpler|example)\b/i;

const IDEMPOTENT_ACTIONS = new Set([
  "open_app",
  "open_url",
  "open_settings",
  "set_alarm",
  "set_timer",
  "dial_number",
  "write_file",
  "move_file",
  "toggle_flashlight",
  "set_volume",
  "set_brightness",
  "write_clipboard",
  "list_installed_apps",
  "lookup_contact",
  "create_calendar_event",
  "reply_notification",
  "dismiss_notification",
  "lock_screen",
]);

const SCREEN_MUTATION_ACTIONS = new Set([
  "click_node",
  "click_text",
  "tap_xy",
  "double_tap_xy",
  "long_press_xy",
  "swipe_xy",
  "scroll",
  "type_text",
  "global_action",
]);

const ALLOW_RETRY_AFTER_FAIL = new Set([
  "read_screen",
  "wait_ms",
  "look_screen",
  "media_control",
  "scroll",
]);

function normalizeCommand(cmd: string): string {
  return cmd.toLowerCase().replace(/[^\w\s]/g, "").replace(/\s+/g, " ").trim();
}

function stableStringify(obj: unknown): string {
  if (!obj || typeof obj !== "object" || Array.isArray(obj)) return JSON.stringify(obj ?? {});
  const rec = obj as Record<string, unknown>;
  const sorted: Record<string, unknown> = {};
  for (const key of Object.keys(rec).sort()) sorted[key] = rec[key];
  return JSON.stringify(sorted);
}

function actionFingerprint(step: PlannedStep): string {
  return `${step.driver}:${step.action}:${stableStringify(step.params)}`;
}

function isAbortLike(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err);
  return /aborted|newer_input|interrupt|kill_switch|preempted|modified|user_takeover|ws_closed|loser|parent_cancelled/i.test(msg);
}

function timingSafeEqualStr(a: string, b: string): boolean {
  const enc = new TextEncoder();
  const ab = enc.encode(a);
  const bb = enc.encode(b);
  if (ab.length !== bb.length) return false;
  let diff = 0;
  for (let i = 0; i < ab.length; i++) diff |= ab[i] ^ bb[i];
  return diff === 0;
}

function parseScreenSnapshot(raw: unknown): ScreenSnapshot | null {
  if (!raw || typeof raw !== "object") return null;
  const r = raw as Record<string, unknown>;
  const text = String(r.text ?? "").trim();
  if (!text) return null;
  return {
    packageName: String(r.packageName ?? r.package ?? ""),
    hash: String(r.hash ?? ""),
    capturedAt: Number(r.capturedAt ?? Date.now()),
    text: text.slice(0, 5_000),
  };
}

async function mintGeminiLiveToken(apiKey?: string): Promise<Record<string, unknown>> {
  if (!apiKey) return { ok: false, error: "GEMINI_API_KEY secret is not configured." };
  try {
    const expireTime = new Date(Date.now() + 30 * 60 * 1000).toISOString();
    const newSessionExpireTime = new Date(Date.now() + 2 * 60 * 1000).toISOString();
    const res = await fetch("https://generativelanguage.googleapis.com/v1beta/auth_tokens", {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-goog-api-key": apiKey },
      body: JSON.stringify({ uses: 1, expireTime, newSessionExpireTime }),
    });
    if (!res.ok) return { ok: false, error: `Gemini auth_tokens HTTP ${res.status}` };
    const data = (await res.json()) as { name?: string };
    if (!data.name) return { ok: false, error: "Empty ephemeral token response." };
    return {
      ok: true,
      token: data.name,
      model: "models/gemini-live-1",
      wsUrl: `wss://generativelanguage.googleapis.com/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContentConstrained?access_token=${encodeURIComponent(data.name)}`,
      expireTime,
    };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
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
        body: JSON.stringify({ api_key: tavilyKey, query: q, max_results: 5, search_depth: "basic" }),
      });
      if (res.ok) {
        const data = (await res.json()) as { results?: Array<{ title?: string; url?: string; content?: string }> };
        const out = (data.results ?? [])
          .map((r, i) => `${i + 1}. ${r.title} (${r.url})\n${(r.content ?? "").slice(0, 260)}`)
          .join("\n\n");
        if (out) return { ok: true, detail: out.slice(0, 4_500) };
      }
    } catch {
      // Fall through
    }
  }

  try {
    const res = await fetch(`https://html.duckduckgo.com/html/?q=${encodeURIComponent(q)}`, {
      headers: { "User-Agent": "Mozilla/5.0 (Linux; Android 15) VESTA-NECTRRA/1.0.1" },
    });
    if (res.ok) {
      const html = await res.text();
      const matches = [...html.matchAll(/class="result__a"[^>]*href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/gi)].slice(0, 5);
      if (matches.length > 0) {
        return {
          ok: true,
          detail: matches
            .map((m, i) => `${i + 1}. ${m[2].replace(/<[^>]+>/g, "").trim()} -> ${m[1].replace(/&amp;/g, "&")}`)
            .join("\n")
            .slice(0, 4_000),
        };
      }
    }
  } catch {
    // Fall through
  }

  try {
    const res = await fetch(
      `https://en.wikipedia.org/w/api.php?action=opensearch&search=${encodeURIComponent(q)}&limit=5&namespace=0&format=json`,
      { headers: { "User-Agent": "VESTA-NECTRRA/1.0.1" } }
    );
    if (res.ok) {
      const data = (await res.json()) as [string, string[], string[], string[]];
      const lines = (data[1] ?? []).map((title, i) => `${i + 1}. ${title} — ${data[2]?.[i] ?? ""} (${data[3]?.[i] ?? ""})`);
      if (lines.length > 0) return { ok: true, detail: lines.join("\n").slice(0, 4_000) };
    }
  } catch {
    // Fall through
  }

  return { ok: false, detail: "Live web search unavailable right now." };
}

async function runEdgeWebFetch(urlStr: string): Promise<{ ok: boolean; detail: string }> {
  if (!isSafePublicUrl(urlStr)) return { ok: false, detail: "Blocked non-public or invalid URL." };
  const res = await fetch(urlStr, {
    redirect: "manual",
    headers: { "User-Agent": "VESTA-NECTRRA/1.0.1 (+personal-agent)" },
  });
  const target =
    res.status >= 300 && res.status < 400 && res.headers.get("location")
      ? new URL(res.headers.get("location")!, urlStr).toString()
      : null;
  const finalRes =
    target && isSafePublicUrl(target)
      ? await fetch(target, { redirect: "manual", headers: { "User-Agent": "VESTA-NECTRRA/1.0.1 (+personal-agent)" } })
      : res;
  const clean = (await finalRes.text())
    .replace(/<script[\s\S]*?<\/script>/gi, " ")
    .replace(/<style[\s\S]*?<\/style>/gi, " ")
    .replace(/<[^>]+>/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  return { ok: finalRes.ok, detail: `HTTP ${finalRes.status}: ${clean.slice(0, 5_000)}` };
}

async function runEdgeGitHubApi(params: Record<string, unknown>, token?: string): Promise<{ ok: boolean; detail: string }> {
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
    "User-Agent": "VESTA-NECTRRA/1.0.1",
    "X-GitHub-Api-Version": "2022-11-28",
  };
  if (token) headers.Authorization = `Bearer ${token}`;
  if (params.body && method !== "GET") headers["Content-Type"] = "application/json";
  const res = await fetch(`https://api.github.com${path}`, {
    method,
    headers,
    body: params.body && method !== "GET" ? JSON.stringify(params.body) : undefined,
  });
  return { ok: res.ok, detail: `GitHub HTTP ${res.status}: ${(await res.text()).slice(0, 5_500)}` };
}

export class VestaSessionDO extends DurableObject<Env> {
  private activeAbort: AbortController | null = null;
  private intakeChain: Promise<void> = Promise.resolve();
  private parallelTasks = new Map<string, ParallelTask>();
  private parallelAborts = new Map<string, AbortController>();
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
      CREATE TABLE IF NOT EXISTS memories (
        k TEXT PRIMARY KEY,
        category TEXT NOT NULL,
        value TEXT NOT NULL,
        updated_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS playbooks (
        id TEXT PRIMARY KEY,
        app TEXT NOT NULL,
        rule TEXT NOT NULL,
        updated_at INTEGER NOT NULL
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

  private getLatestScreen(): ScreenSnapshot | null {
    return this.getKv<ScreenSnapshot | null>("latest_screen", null);
  }

  private saveLatestScreen(snap: ScreenSnapshot | null): void {
    this.setKv("latest_screen", snap);
  }

  private broadcast(msg: VestaEnvelope): void {
    const serialized = JSON.stringify(msg);
    for (const sock of this.ctx.getWebSockets()) {
      const meta = sock.deserializeAttachment() as SocketMeta | null;
      if (meta?.authenticated) {
        try {
          sock.send(serialized);
        } catch {
          // Socket already closed
        }
      }
    }
  }

  private sendDirect(ws: WebSocket, msg: VestaEnvelope): void {
    try {
      ws.send(JSON.stringify(msg));
    } catch {
      // Socket closed
    }
  }

  private hasClosedLoopClient(): boolean {
    for (const sock of this.ctx.getWebSockets()) {
      const meta = sock.deserializeAttachment() as SocketMeta | null;
      if (meta?.authenticated && meta.supportsClosedLoop) return true;
    }
    return false;
  }

  private async armDeadmanAlarm(): Promise<void> {
    try {
      await this.ctx.storage.setAlarm(Date.now() + ACTION_DEADMAN_MS);
    } catch {
      // Ignore
    }
  }

  private async clearDeadmanAlarm(): Promise<void> {
    try {
      await this.ctx.storage.deleteAlarm();
    } catch {
      // Ignore
    }
  }

  async alarm(): Promise<void> {
    const fg = this.getKv<ActiveTask | null>("foreground_task", null);
    if (!fg || fg.awaitingApprovalId || !fg.pendingStep) return;

    const elapsed = Date.now() - (fg.lastActivityAt || fg.startedAt);
    if (elapsed < ACTION_DEADMAN_MS - 2_000) {
      await this.armDeadmanAlarm();
      return;
    }

    const stalledStep = fg.pendingStep;
    fg.pendingStep = null;
    fg.awaitingApprovalId = null;
    const paused = this.getKv<ActiveTask[]>("paused_tasks", []);
    paused.push(fg);
    this.setKv("paused_tasks", paused.slice(-3));
    this.setKv("foreground_task", null);
    this.pendingScreenImage = null;
    this.logAudit("DEADMAN_PAUSED", 1, `No result from phone for "${stalledStep.title}" after 25s; paused safely.`);
    this.emitQueueUpdate();
    this.broadcast(makeEnvelope("STATE_UPDATE", { state: "IDLE", spokenText: "Paused timed-out step." }));
    this.broadcast(
      makeEnvelope("CHAT_REPLY", {
        text: `Step "${stalledStep.title}" didn't respond within 25 seconds (connection blip or app freeze), so I paused "${fg.title}" safely. Say "resume" whenever you want to retry.`,
        spokenText: "A step timed out, so I paused that task safely.",
        spokenSummary: "Paused timed-out task.",
        mode: "DEADMAN_PAUSED",
      })
    );
    this.emitStateSync();
  }

  private emitStateSync(target?: WebSocket): void {
    const fg = this.getKv<ActiveTask | null>("foreground_task", null);
    const queue = this.getKv<QueuedTask[]>("task_queue", []);
    const paused = this.getKv<ActiveTask[]>("paused_tasks", []);
    const screen = this.getLatestScreen();
    const envMsg = makeEnvelope("STATE_SYNC", {
      state: fg ? (fg.awaitingApprovalId ? "AWAITING_APPROVAL" : fg.pendingStep ? "ACTING" : "PLANNING") : "IDLE",
      active: fg
        ? {
            taskId: fg.taskId,
            title: fg.title,
            stepCount: fg.stepCount,
            targetPackage: fg.targetPackage,
            pendingStepId: fg.pendingStep?.stepId ?? null,
          }
        : null,
      queuedCount: queue.length,
      pausedCount: paused.length,
      parallelCount: this.parallelTasks.size,
      latestPackage: screen?.packageName ?? "",
    });
    if (target) this.sendDirect(target, envMsg);
    else this.broadcast(envMsg);
  }

  private isDuplicateUserCommand(envelopeId: string, command: string, isBargeIn: boolean): boolean {
    const now = Date.now();
    const norm = normalizeCommand(command);
    const recent = this.getKv<RecentCommand[]>("recent_commands", []);

    if (envelopeId && recent.some((r) => r.id === envelopeId)) {
      return true;
    }
    if (!isBargeIn && !ALLOW_REPEAT_PATTERN.test(command) && recent.some((r) => r.norm === norm && now - r.at < DUPLICATE_WINDOW_MS)) {
      return true;
    }

    recent.push({ id: envelopeId, norm, at: now });
    this.setKv("recent_commands", recent.slice(-60));
    return false;
  }

  private getMemories(): MemoryItem[] {
    const rows = this.ctx.storage.sql
      .exec("SELECT category, k, value FROM memories ORDER BY updated_at DESC LIMIT 40")
      .toArray();
    return rows.map((r) => ({
      category: String((r as { category?: string }).category ?? "fact"),
      key: String((r as { k?: string }).k ?? ""),
      value: String((r as { value?: string }).value ?? ""),
    }));
  }

  private saveMemory(item: MemoryItem): void {
    if (!item.key?.trim() || !item.value?.trim()) return;
    this.ctx.storage.sql.exec(
      "INSERT OR REPLACE INTO memories (k, category, value, updated_at) VALUES (?, ?, ?, ?)",
      item.key.trim().slice(0, 80),
      (item.category || "fact").slice(0, 30),
      item.value.trim().slice(0, 260),
      Date.now()
    );
  }

  private deleteMemory(key: string): void {
    this.ctx.storage.sql.exec("DELETE FROM memories WHERE k = ?", key);
  }

  private getPlaybooks(): PlaybookItem[] {
    const rows = this.ctx.storage.sql
      .exec("SELECT id, app, rule FROM playbooks ORDER BY updated_at DESC LIMIT 30")
      .toArray();
    return rows.map((r) => ({
      id: String((r as { id?: string }).id ?? ""),
      app: String((r as { app?: string }).app ?? "general"),
      rule: String((r as { rule?: string }).rule ?? ""),
    }));
  }

  private savePlaybook(item: PlaybookItem): void {
    if (!item.app?.trim() || !item.rule?.trim()) return;
    const id = item.id?.trim() || `${item.app.toLowerCase().trim()}::${item.rule.slice(0, 40).toLowerCase()}`;
    this.ctx.storage.sql.exec(
      "INSERT OR REPLACE INTO playbooks (id, app, rule, updated_at) VALUES (?, ?, ?, ?)",
      id,
      item.app.trim().slice(0, 40),
      item.rule.trim().slice(0, 260),
      Date.now()
    );
  }

  private deletePlaybook(id: string): void {
    this.ctx.storage.sql.exec("DELETE FROM playbooks WHERE id = ?", id);
  }

  private emitMemorySnapshot(target: WebSocket, replyToId?: string): void {
    const recentAudit = this.ctx.storage.sql
      .exec("SELECT id, created_at, event_type, risk_tier, summary FROM audit_log ORDER BY created_at DESC LIMIT 25")
      .toArray();
    this.sendDirect(target, makeEnvelope("MEMORY_SNAPSHOT", { memories: this.getMemories(), playbooks: this.getPlaybooks(), recentAudit }, replyToId));
  }

  private pushHistory(role: "user" | "vesta", lane: "chat" | "task", text: string): void {
    const hist = this.getKv<ChatTurn[]>("history", []);
    hist.push({ role, lane, text: text.slice(0, 600) });
    this.setKv("history", hist.slice(-14));
  }

  private expireStaleTaskIfNeeded(notify: boolean): void {
    const fg = this.getKv<ActiveTask | null>("foreground_task", null);
    if (!fg || fg.awaitingApprovalId) return;
    if (Date.now() - (fg.lastActivityAt || fg.startedAt) <= STALE_TASK_TTL_MS) return;

    this.activeAbort?.abort("stale_expired");
    this.activeAbort = null;
    this.pendingScreenImage = null;
    void this.clearDeadmanAlarm();
    fg.pendingStep = null;
    const paused = this.getKv<ActiveTask[]>("paused_tasks", []);
    paused.push(fg);
    this.setKv("paused_tasks", paused.slice(-3));
    this.setKv("foreground_task", null);
    this.logAudit("TASK_STALE_PAUSED", 0, `Auto-paused stale task: ${fg.title}`);
    this.emitQueueUpdate();
    if (notify) {
      this.broadcast(makeEnvelope("CHAT_REPLY", { text: `Paused idle task "${fg.title}". Say "resume" to continue.`, spokenText: "Paused your idle previous task.", spokenSummary: "Paused your idle previous task.", mode: "STALE_PAUSED" }));
    }
  }

  private pauseForegroundTask(reason: string, userMessage: string, spoken: string): void {
    const fg = this.getKv<ActiveTask | null>("foreground_task", null);
    if (!fg) return;
    this.activeAbort?.abort(reason);
    this.activeAbort = null;
    this.pendingScreenImage = null;
    void this.clearDeadmanAlarm();
    fg.pendingStep = null;
    fg.awaitingApprovalId = null;
    const paused = this.getKv<ActiveTask[]>("paused_tasks", []);
    paused.push(fg);
    this.setKv("paused_tasks", paused.slice(-3));
    this.setKv("foreground_task", null);
    this.logAudit("USER_TAKEOVER", 0, `${reason}: ${fg.title}`);
    this.emitQueueUpdate();
    this.broadcast(makeEnvelope("STATE_UPDATE", { state: "IDLE", spokenText: spoken }));
    this.broadcast(makeEnvelope("CHAT_REPLY", { text: userMessage, spokenText: spoken, spokenSummary: spoken, mode: "USER_TAKEOVER" }));
  }

  private buildSummary(): ActiveSummary {
    const fg = this.getKv<ActiveTask | null>("foreground_task", null);
    const queue = this.getKv<QueuedTask[]>("task_queue", []);
    const paused = this.getKv<ActiveTask[]>("paused_tasks", []);
    const screen = this.getLatestScreen();
    return {
      hasForeground: Boolean(fg),
      foregroundCommand: fg?.command ?? "",
      foregroundStepCount: fg?.stepCount ?? 0,
      queuedCount: queue.length,
      pausedCount: paused.length,
      parallelCommands: [...this.parallelTasks.values()].map((p) => p.title),
      activePackage: screen?.packageName ?? "",
    };
  }

  private emitQueueUpdate(): void {
    const fg = this.getKv<ActiveTask | null>("foreground_task", null);
    const queue = this.getKv<QueuedTask[]>("task_queue", []);
    const paused = this.getKv<ActiveTask[]>("paused_tasks", []);
    this.broadcast(
      makeEnvelope("QUEUE_UPDATE", {
        active: fg ? { taskId: fg.taskId, title: fg.title, stepCount: fg.stepCount, targetPackage: fg.targetPackage } : null,
        queued: queue.map((q) => ({ taskId: q.taskId, title: q.title, prePlanReady: q.prePlanReady, prePlanHint: q.prePlanHint })),
        paused: paused.map((p) => ({ taskId: p.taskId, title: p.title, stepCount: p.stepCount })),
        parallel: [...this.parallelTasks.values()].map((p) => ({ taskId: p.taskId, title: p.title })),
      })
    );
  }

  private logAudit(eventType: string, riskTier: number, summary: string): void {
    try {
      this.ctx.storage.sql.exec(
        "INSERT INTO audit_log (id, created_at, event_type, risk_tier, summary) VALUES (?, ?, ?, ?, ?)",
        crypto.randomUUID(),
        Date.now(),
        eventType,
        riskTier,
        summary.slice(0, 400)
      );
    } catch {
      // Never break socket
    }
  }

  async fetch(request: Request): Promise<Response> {
    if (request.headers.get("Upgrade")?.toLowerCase() !== "websocket") {
      return new Response("Expected WebSocket Upgrade", { status: 426 });
    }
    const pair = new WebSocketPair();
    const [client, server] = Object.values(pair);
    this.ctx.acceptWebSocket(server);
    server.serializeAttachment({ authenticated: false, deviceId: "", supportsClosedLoop: false } satisfies SocketMeta);
    return new Response(null, { status: 101, webSocket: client });
  }

  async webSocketMessage(ws: WebSocket, message: string | ArrayBuffer): Promise<void> {
    try {
      const raw = typeof message === "string" ? message : new TextDecoder().decode(message);
      let envelope: VestaEnvelope<Record<string, unknown>>;
      try {
        envelope = JSON.parse(raw) as VestaEnvelope<Record<string, unknown>>;
      } catch {
        this.sendDirect(ws, makeEnvelope("ERROR", { code: "BAD_JSON", message: "Invalid JSON envelope" }));
        return;
      }

      if (envelope.type === "PING") {
        this.sendDirect(ws, makeEnvelope("PONG", { ok: true, serverTime: Date.now() }, envelope.id));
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
          this.logAudit("AUTH_FAILED", 2, `Rejected pairing from ${deviceId}`);
          this.sendDirect(ws, makeEnvelope("ERROR", { code: "UNAUTHORIZED", message: "Invalid pairing token" }));
          ws.close(1008, "Unauthorized");
          return;
        }

        ws.serializeAttachment({ authenticated: true, deviceId, supportsClosedLoop } satisfies SocketMeta);
        const providers = listConfiguredProviders(this.env);
        this.logAudit("AUTH_OK", 0, `Paired ${deviceId} (closedLoop=${supportsClosedLoop})`);
        this.sendDirect(
          ws,
          makeEnvelope("READY", {
            server: "vesta-core-edge",
            version: "1.0.1",
            activeTier: providers.length ? "T1" : "T0",
            providers: providers.length ? providers : ["local-reflex"],
            memoryCount: this.getMemories().length,
            playbookCount: this.getPlaybooks().length,
          })
        );
        this.expireStaleTaskIfNeeded(false);
        this.emitQueueUpdate();
        this.emitStateSync(ws);
        return;
      }

      if (!meta.authenticated) {
        this.sendDirect(ws, makeEnvelope("ERROR", { code: "AUTH_REQUIRED", message: "Send AUTH first" }));
        return;
      }

      if (envelope.type === "KILL_SWITCH") {
        this.cancelAll("Emergency stop triggered.");
        this.sendDirect(ws, makeEnvelope("ACK", { status: "stopped" }, envelope.id));
        return;
      }

      if (envelope.type === "REQUEST_LIVE_TOKEN") {
        const result = await mintGeminiLiveToken(this.env.GEMINI_API_KEY);
        this.sendDirect(ws, makeEnvelope("LIVE_TOKEN", result, envelope.id));
        return;
      }

      if (envelope.type === "LIST_MEMORY") {
        this.emitMemorySnapshot(ws, envelope.id);
        return;
      }
      if (envelope.type === "UPSERT_MEMORY") {
        this.saveMemory({ category: String(envelope.payload?.category ?? "fact"), key: String(envelope.payload?.key ?? ""), value: String(envelope.payload?.value ?? "") });
        this.emitMemorySnapshot(ws, envelope.id);
        return;
      }
      if (envelope.type === "DELETE_MEMORY") {
        this.deleteMemory(String(envelope.payload?.key ?? ""));
        this.emitMemorySnapshot(ws, envelope.id);
        return;
      }
      if (envelope.type === "UPSERT_PLAYBOOK") {
        this.savePlaybook({ id: envelope.payload?.id ? String(envelope.payload.id) : undefined, app: String(envelope.payload?.app ?? "general"), rule: String(envelope.payload?.rule ?? "") });
        this.emitMemorySnapshot(ws, envelope.id);
        return;
      }
      if (envelope.type === "DELETE_PLAYBOOK") {
        this.deletePlaybook(String(envelope.payload?.id ?? ""));
        this.emitMemorySnapshot(ws, envelope.id);
        return;
      }

      if (envelope.type === "INTERRUPT") {
        this.activeAbort?.abort("interrupt");
        this.activeAbort = null;
        this.logAudit("INTERRUPT", 0, String(envelope.payload?.note ?? "User interrupted"));
        this.broadcast(makeEnvelope("STATE_UPDATE", { state: "LISTENING", reason: "user_interrupt", spokenText: "Listening." }));
        return;
      }

      if (envelope.type === "USER_TAKEOVER") {
        const toPkg = String(envelope.payload?.toPackage ?? "another app");
        const fg = this.getKv<ActiveTask | null>("foreground_task", null);
        if (fg && !fg.awaitingApprovalId && (!fg.targetPackage || toPkg !== fg.targetPackage)) {
          this.pauseForegroundTask(
            "user_takeover",
            `Looks like you switched away from "${fg.title}". I paused it safely — say "resume" to finish it, or tell me what's next.`,
            "Paused that task since you switched apps."
          );
        }
        return;
      }

      if (envelope.type === "UI_TREE_DIFF") {
        const snap = parseScreenSnapshot(envelope.payload?.screenSnapshot) ?? {
          packageName: String(envelope.payload?.packageName ?? ""),
          hash: String(envelope.payload?.hash ?? ""),
          capturedAt: Date.now(),
          text: String(envelope.payload?.screen ?? JSON.stringify(envelope.payload ?? {})).slice(0, 5_000),
        };
        if (snap.text) this.saveLatestScreen(snap);
        return;
      }

      if (envelope.type === "APPROVAL_DECISION") {
        const approvalId = String(envelope.payload?.approvalId ?? "");
        const approved = Boolean(envelope.payload?.approved);
        const task = this.getKv<ActiveTask | null>("foreground_task", null);
        if (!task || task.awaitingApprovalId !== approvalId || !task.pendingStep) return;

        const step = task.pendingStep;
        task.awaitingApprovalId = null;
        task.lastActivityAt = Date.now();

        if (!approved) {
          this.pendingScreenImage = null;
          this.setKv("foreground_task", null);
          await this.clearDeadmanAlarm();
          this.logAudit("APPROVAL_DENIED", 2, step.title);
          const msg = `Cancelled before Tier-2 action: ${step.title}.`;
          this.pushHistory("vesta", "task", msg);
          this.broadcast(makeEnvelope("TASK_COMPLETE", { taskId: task.taskId, verified: false, summary: msg, spokenText: "Cancelled.", totalMs: Date.now() - task.startedAt }));
          await this.promoteNextOrIdle();
          return;
        }

        this.logAudit("APPROVAL_GRANTED", 2, step.title);
        this.setKv("foreground_task", task);
        await this.executeOrDispatchStep(task, step, true);
        return;
      }

      if (envelope.type === "ACTION_RESULT") {
        this.sendDirect(ws, makeEnvelope("ACK", { status: "action_result_ok" }, envelope.id));
        const task = this.getKv<ActiveTask | null>("foreground_task", null);
        if (!task) return;
        const taskId = String(envelope.payload?.taskId ?? "");
        if (taskId && taskId !== task.taskId) return;
        const step = task.pendingStep;
        if (!step) return;
        const stepId = String(envelope.payload?.stepId ?? "");
        if (stepId && stepId !== step.stepId) return;

        await this.clearDeadmanAlarm();

        const ok = Boolean(envelope.payload?.ok);
        const latencyMs = Number(envelope.payload?.latencyMs ?? 0);
        const detail = String(envelope.payload?.detail ?? "");
        const activePkg = String(envelope.payload?.activePackage ?? "");
        const img = typeof envelope.payload?.imageBase64 === "string" ? envelope.payload.imageBase64 : "";

        const pigSnap = parseScreenSnapshot(envelope.payload?.screenSnapshot);
        let screenChanged: boolean | null =
          typeof envelope.payload?.screenChanged === "boolean" ? envelope.payload.screenChanged : null;

        if (pigSnap) {
          if (screenChanged === null && task.lastScreenHash && pigSnap.hash) {
            screenChanged = pigSnap.hash !== task.lastScreenHash;
          }
          task.lastScreenHash = pigSnap.hash || task.lastScreenHash;
          this.saveLatestScreen(pigSnap);
        } else if (step.action === "read_screen" && ok && detail) {
          this.saveLatestScreen({ packageName: activePkg, hash: String(detail.length), capturedAt: Date.now(), text: detail.slice(0, 5_000) });
        }

        const fp = actionFingerprint(step);
        if (!ok) {
          task.stuckCount = (task.stuckCount ?? 0) + 1;
          if (!ALLOW_RETRY_AFTER_FAIL.has(step.action)) {
            const fails = task.failedFingerprints ?? [];
            if (!fails.includes(fp)) fails.push(fp);
            task.failedFingerprints = fails.slice(-15);
          }
        } else if (SCREEN_MUTATION_ACTIONS.has(step.action) && screenChanged === false) {
          task.stuckCount = (task.stuckCount ?? 0) + 1;
        } else if (screenChanged === true || step.action === "open_app" || step.action === "open_url" || step.action === "read_screen") {
          task.stuckCount = 0;
          // Screen changed or refreshed — previously failed node IDs may now be valid again
          task.failedFingerprints = [];
        }

        if (activePkg && activePkg !== "com.nectrra.vesta" && (step.action === "open_app" || step.action === "open_url" || !task.targetPackage)) {
          task.targetPackage = activePkg;
        }
        this.pendingScreenImage = step.action === "look_screen" && ok && img && img.length <= 350_000 ? img : null;

        if (ok && IDEMPOTENT_ACTIONS.has(step.action)) {
          const fps = task.succeededFingerprints ?? [];
          if (!fps.includes(fp)) fps.push(fp);
          task.succeededFingerprints = fps.slice(-20);
        }

        task.observations.push({
          stepId: step.stepId,
          title: step.title,
          driver: step.driver,
          action: step.action,
          ok,
          latencyMs,
          detail: detail.slice(0, 5_000),
          screenChanged,
        });
        task.pendingStep = null;
        task.stepCount += 1;
        task.lastActivityAt = Date.now();
        this.setKv("foreground_task", task);

        this.broadcast(makeEnvelope("STEP_UPDATE", { taskId: task.taskId, stepId: step.stepId, phase: ok ? "VERIFIED" : "FAILED", title: step.title, driver: step.driver, riskTier: step.riskTier, latencyMs, detail: detail.slice(0, 360) }));

        await this.runLoopTick(task);
        return;
      }

      if (envelope.type === "USER_COMMAND") {
        const command = String(envelope.payload?.command ?? "").trim();
        if (!command) return;

        const rawInt = envelope.payload?.interruptedContext as Record<string, unknown> | undefined;
        const interruptedContext: InterruptedContext | null = rawInt?.wasSpeaking
          ? { wasSpeaking: true, spokenExcerpt: String(rawInt.spokenExcerpt ?? "").slice(0, 320) }
          : null;

        if (this.isDuplicateUserCommand(envelope.id, command, Boolean(interruptedContext?.wasSpeaking))) {
          this.sendDirect(ws, makeEnvelope("ACK", { status: "deduplicated" }, envelope.id));
          this.logAudit("DEDUP_DROPPED", 0, `Skipped duplicate: ${command.slice(0, 90)}`);
          return;
        }

        this.sendDirect(ws, makeEnvelope("ACK", { status: "accepted" }, envelope.id));

        const pigSnap = parseScreenSnapshot(envelope.payload?.screenSnapshot);
        if (pigSnap) this.saveLatestScreen(pigSnap);

        const rawCandidates = envelope.payload?.candidates;
        const speechCandidates = Array.isArray(rawCandidates)
          ? rawCandidates.map((c) => String(c ?? "").trim()).filter(Boolean).slice(0, 3)
          : [];

        this.intakeChain = this.intakeChain
          .then(async () => {
            this.expireStaleTaskIfNeeded(false);
            await this.handleUserInput(command, speechCandidates, interruptedContext);
          })
          .catch((err) => {
            if (isAbortLike(err)) return;
            const msg = err instanceof Error ? err.message : String(err);
            this.logAudit("INTAKE_GUARD", 1, msg);
            this.broadcast(makeEnvelope("CHAT_REPLY", { text: `Hit a quick error (${msg.slice(0, 120)}). Connection is still live — please retry.`, spokenText: "Sorry, please repeat that.", spokenSummary: "Sorry, please repeat that.", mode: "ERROR_RECOVERED", provider: "error-guard", latencyMs: 0 }));
            this.broadcast(makeEnvelope("STATE_UPDATE", { state: "IDLE" }));
          });
        await this.intakeChain;
      }
    } catch (err) {
      if (isAbortLike(err)) return;
      const msg = err instanceof Error ? err.message : String(err);
      this.logAudit("SOCKET_GUARD", 1, msg);
      this.broadcast(makeEnvelope("CHAT_REPLY", { text: `Hit a temporary error (${msg.slice(0, 140)}). Connection is still live.`, spokenText: "Sorry, hit a quick snag. Please try again.", spokenSummary: "Sorry, hit a quick snag.", mode: "ERROR_RECOVERED", provider: "error-guard", latencyMs: 0 }));
      this.broadcast(makeEnvelope("STATE_UPDATE", { state: "IDLE" }));
    }
  }

  private cancelAll(reason: string): void {
    this.activeAbort?.abort("kill_switch");
    this.activeAbort = null;
    for (const ac of this.parallelAborts.values()) ac.abort("kill_switch");
    this.parallelAborts.clear();
    this.parallelTasks.clear();
    this.pendingScreenImage = null;
    void this.clearDeadmanAlarm();
    this.setKv("foreground_task", null);
    this.setKv("task_queue", []);
    this.setKv("paused_tasks", []);
    this.logAudit("KILL_SWITCH", 1, reason);
    this.emitQueueUpdate();
    this.broadcast(makeEnvelope("STATE_UPDATE", { state: "STOPPED", reason: "kill_switch", spokenText: "Stopped." }));
  }

  private makeActiveTask(taskId: string, title: string, command: string, prePlanHint = ""): ActiveTask {
    const now = Date.now();
    return {
      taskId,
      title,
      command,
      prePlanHint,
      stepCount: 0,
      targetPackage: "",
      lastActivityAt: now,
      lastScreenHash: "",
      stuckCount: 0,
      pendingStep: null,
      awaitingApprovalId: null,
      succeededFingerprints: [],
      failedFingerprints: [],
      observations: [],
      startedAt: now,
    };
  }

  private async handleUserInput(
    input: string,
    speechCandidates: string[] = [],
    interruptedContext: InterruptedContext | null = null
  ): Promise<void> {
    const summary = this.buildSummary();
    const history = this.getKv<ChatTurn[]>("history", []);
    const memories = this.getMemories();
    const playbooks = this.getPlaybooks();

    const decision = await arbitrateInputWithFailover(
      input,
      summary,
      history,
      memories,
      playbooks,
      this.env,
      undefined,
      speechCandidates,
      interruptedContext
    );

    this.logAudit("ARBITER", 0, `[${decision.mode}/${decision.provider}:${decision.latencyMs}ms] ${interruptedContext?.wasSpeaking ? "(BARGE-IN) " : ""}${input.slice(0, 70)}`);

    if (decision.mode === "CANCEL_ALL") {
      this.cancelAll("User requested cancel all.");
      this.broadcast(makeEnvelope("CHAT_REPLY", { text: "Stopped all active and queued tasks.", spokenText: "Stopped.", spokenSummary: "Stopped.", mode: "CANCEL_ALL", latencyMs: decision.latencyMs, provider: decision.provider }));
      return;
    }

    if (decision.mode === "REMEMBER_OR_CORRECT") {
      if (decision.memoryItem) this.saveMemory(decision.memoryItem);
      if (decision.playbookItem) this.savePlaybook(decision.playbookItem);
      const reply = decision.reply || "Got it — saved so I remember it next time.";
      const spoken = decision.spokenText || "Saved to memory.";
      this.pushHistory("user", "chat", input);
      this.pushHistory("vesta", "chat", reply);
      this.broadcast(makeEnvelope("CHAT_REPLY", { text: reply, spokenText: spoken, spokenSummary: spoken, mode: "REMEMBER_OR_CORRECT", latencyMs: decision.latencyMs, provider: decision.provider }));
      return;
    }

    if (decision.mode === "CHAT_ONLY" || decision.mode === "CHAT_PARALLEL") {
      this.pushHistory("user", "chat", input);
      try {
        const chatRes = await chatWithFailover(input, summary, history, memories, this.env, undefined, speechCandidates, interruptedContext);
        this.pushHistory("vesta", "chat", chatRes.reply);
        this.broadcast(makeEnvelope("CHAT_REPLY", { text: chatRes.reply, spokenText: chatRes.spokenText, spokenSummary: chatRes.spokenSummary, mode: decision.mode, runningParallelWithTask: decision.mode === "CHAT_PARALLEL", provider: chatRes.provider, model: chatRes.model, tier: chatRes.tier, latencyMs: chatRes.latencyMs }));
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        this.broadcast(makeEnvelope("CHAT_REPLY", { text: `All AI pools are momentarily busy (${msg.slice(0, 100)}). Please ask again in a few seconds.`, spokenText: "AI pools are busy — try again in a second.", spokenSummary: "AI pools are busy.", mode: decision.mode, provider: "error-guard", latencyMs: 0 }));
      }
      return;
    }

    if (decision.mode === "RUN_PARALLEL" && decision.parallelTool) {
      const pTask: ParallelTask = { taskId: crypto.randomUUID(), title: decision.taskTitle || input.slice(0, 42), command: input, startedAt: Date.now() };
      this.pushHistory("user", "task", input);
      const reply = decision.reply || `Running "${pTask.title}" in parallel while your screen task continues.`;
      const spoken = decision.spokenText || "Running that in parallel.";
      this.broadcast(makeEnvelope("CHAT_REPLY", { text: reply, spokenText: spoken, spokenSummary: spoken, mode: "RUN_PARALLEL", provider: decision.provider, latencyMs: decision.latencyMs }));
      this.ctx.waitUntil(this.runParallelServerTask(pTask, decision.parallelTool));
      return;
    }

    if (decision.mode === "QUEUE_AFTER_A") {
      const queue = this.getKv<QueuedTask[]>("task_queue", []);
      const norm = normalizeCommand(input);
      if (queue.some((q) => normalizeCommand(q.command) === norm)) {
        this.logAudit("DEDUP_QUEUE", 0, `Already queued: ${input.slice(0, 80)}`);
        return;
      }
      const qTask: QueuedTask = { taskId: crypto.randomUUID(), title: decision.taskTitle || input.slice(0, 44), command: input, prePlanHint: "", prePlanReady: false, createdAt: Date.now() };
      queue.push(qTask);
      this.setKv("task_queue", queue);
      this.pushHistory("user", "task", input);
      const reply = decision.reply || `Finishing your current task first — queued "${qTask.title}" right after.`;
      const spoken = decision.spokenText || "Queued behind current task.";
      this.pushHistory("vesta", "chat", reply);
      this.emitQueueUpdate();
      this.broadcast(makeEnvelope("CHAT_REPLY", { text: reply, spokenText: spoken, spokenSummary: spoken, mode: "QUEUE_AFTER_A", provider: decision.provider, latencyMs: decision.latencyMs }));
      this.ctx.waitUntil(this.prePlanQueuedTask(qTask.taskId, input));
      return;
    }

    if (decision.mode === "PREEMPT_PAUSE_A") {
      const fg = this.getKv<ActiveTask | null>("foreground_task", null);
      if (fg) {
        this.activeAbort?.abort("preempted");
        this.activeAbort = null;
        await this.clearDeadmanAlarm();
        fg.pendingStep = null;
        fg.awaitingApprovalId = null;
        const paused = this.getKv<ActiveTask[]>("paused_tasks", []);
        paused.push(fg);
        this.setKv("paused_tasks", paused.slice(-3));
      }
      this.pendingScreenImage = null;
      const newTask = this.makeActiveTask(crypto.randomUUID(), decision.taskTitle || input.slice(0, 44), input);
      this.setKv("foreground_task", newTask);
      this.pushHistory("user", "task", input);
      this.emitQueueUpdate();
      const reply = decision.reply || `Paused previous task. Handling "${newTask.title}" now.`;
      const spoken = decision.spokenText || "Switching to urgent task.";
      this.broadcast(makeEnvelope("CHAT_REPLY", { text: reply, spokenText: spoken, spokenSummary: spoken, mode: "PREEMPT_PAUSE_A", latencyMs: decision.latencyMs }));
      await this.runLoopTick(newTask);
      return;
    }

    if (decision.mode === "MODIFY_ACTIVE") {
      const fg = this.getKv<ActiveTask | null>("foreground_task", null);
      if (fg) {
        this.activeAbort?.abort("modified");
        this.activeAbort = null;
        await this.clearDeadmanAlarm();
        fg.command = `${fg.command} (UPDATED INSTRUCTION: ${input})`;
        fg.pendingStep = null;
        fg.stuckCount = 0;
        fg.failedFingerprints = [];
        fg.lastActivityAt = Date.now();
        this.setKv("foreground_task", fg);
        this.pushHistory("user", "task", input);
        const reply = decision.reply || "Updated the active task.";
        const spoken = decision.spokenText || "Adjusting current task.";
        this.broadcast(makeEnvelope("CHAT_REPLY", { text: reply, spokenText: spoken, spokenSummary: spoken, mode: "MODIFY_ACTIVE", latencyMs: decision.latencyMs }));
        await this.runLoopTick(fg);
        return;
      }
    }

    if (decision.mode === "RESUME_PAUSED") {
      const paused = this.getKv<ActiveTask[]>("paused_tasks", []);
      const restored = paused.pop();
      this.setKv("paused_tasks", paused);
      if (restored) {
        restored.lastActivityAt = Date.now();
        restored.stuckCount = 0;
        restored.succeededFingerprints = restored.succeededFingerprints ?? [];
        restored.failedFingerprints = [];
        this.setKv("foreground_task", restored);
        this.emitQueueUpdate();
        this.broadcast(makeEnvelope("CHAT_REPLY", { text: `Resuming "${restored.title}".`, spokenText: "Resuming task.", spokenSummary: "Resuming task.", mode: "RESUME_PAUSED", latencyMs: decision.latencyMs }));
        await this.runLoopTick(restored);
        return;
      }
    }

    const task = this.makeActiveTask(crypto.randomUUID(), decision.taskTitle || input.slice(0, 44), input);
    this.setKv("foreground_task", task);
    this.pushHistory("user", "task", input);
    this.emitQueueUpdate();
    await this.runLoopTick(task);
  }

  private async prePlanQueuedTask(taskId: string, command: string): Promise<void> {
    try {
      const hint = await prePlanTaskWithFailover(command, this.getPlaybooks(), this.getMemories(), this.env);
      if (!hint) return;
      const queue = this.getKv<QueuedTask[]>("task_queue", []);
      const target = queue.find((q) => q.taskId === taskId);
      if (!target) return;
      target.prePlanHint = hint;
      target.prePlanReady = true;
      this.setKv("task_queue", queue);
      this.emitQueueUpdate();
    } catch {
      // Non-fatal
    }
  }

  private async runParallelServerTask(
    pTask: ParallelTask,
    tool: NonNullable<Awaited<ReturnType<typeof arbitrateInputWithFailover>>["parallelTool"]>
  ): Promise<void> {
    const ac = new AbortController();
    this.parallelTasks.set(pTask.taskId, pTask);
    this.parallelAborts.set(pTask.taskId, ac);
    this.emitQueueUpdate();

    try {
      const res =
        tool.driver === "web"
          ? tool.action === "web_search"
            ? await runEdgeWebSearch(String(tool.params.query ?? pTask.command), this.env.TAVILY_API_KEY)
            : await runEdgeWebFetch(String(tool.params.url ?? ""))
          : await runEdgeGitHubApi(tool.params, this.env.GITHUB_TOKEN);
      if (ac.signal.aborted) return;

      const summaryChat = await chatWithFailover(
        `Summarize this parallel result clearly for user request "${pTask.command}":\n${res.detail.slice(0, 3_500)}`,
        this.buildSummary(),
        this.getKv<ChatTurn[]>("history", []),
        this.getMemories(),
        this.env,
        ac.signal
      );
      if (ac.signal.aborted) return;
      this.pushHistory("vesta", "task", summaryChat.reply);
      this.broadcast(makeEnvelope("CHAT_REPLY", { text: `${pTask.title}\n\n${summaryChat.reply}`, spokenText: `Finished ${pTask.title}. ${summaryChat.spokenText}`.slice(0, 2200), spokenSummary: `Finished ${pTask.title}. ${summaryChat.spokenSummary}`.slice(0, 240), mode: "RUN_PARALLEL_RESULT", latencyMs: Date.now() - pTask.startedAt, provider: summaryChat.provider }));
    } catch (err) {
      if (!isAbortLike(err) && !ac.signal.aborted) {
        this.broadcast(makeEnvelope("CHAT_REPLY", { text: `Parallel task "${pTask.title}" failed: ${err instanceof Error ? err.message : String(err)}`, spokenText: "Parallel task failed.", spokenSummary: "Parallel task failed.", mode: "RUN_PARALLEL_RESULT" }));
      }
    } finally {
      this.parallelTasks.delete(pTask.taskId);
      this.parallelAborts.delete(pTask.taskId);
      this.emitQueueUpdate();
    }
  }

  private async promoteNextOrIdle(): Promise<void> {
    try {
      await this.clearDeadmanAlarm();
      const queue = this.getKv<QueuedTask[]>("task_queue", []);
      const next = queue.shift();
      if (next) {
        this.setKv("task_queue", queue);
        const active = this.makeActiveTask(next.taskId, next.title, next.command, next.prePlanHint);
        this.setKv("foreground_task", active);
        this.emitQueueUpdate();
        this.broadcast(makeEnvelope("CHAT_REPLY", { text: `Starting queued task now: "${next.title}".`, spokenText: `Now starting ${next.title}.`, spokenSummary: `Now starting ${next.title}.`, mode: "QUEUE_PROMOTED" }));
        await this.runLoopTick(active);
        return;
      }

      const paused = this.getKv<ActiveTask[]>("paused_tasks", []);
      this.emitQueueUpdate();
      if (paused.length > 0) {
        this.broadcast(makeEnvelope("CHAT_REPLY", { text: `You still have "${paused[paused.length - 1].title}" paused. Say "resume" whenever you want me to finish it.`, spokenText: "Say resume to finish your paused task.", spokenSummary: "Say resume to finish your paused task.", mode: "PAUSED_REMINDER" }));
      }
      this.broadcast(makeEnvelope("STATE_UPDATE", { state: "IDLE" }));
    } catch {
      this.broadcast(makeEnvelope("STATE_UPDATE", { state: "IDLE" }));
    }
  }

  private async runLoopTick(task: ActiveTask): Promise<void> {
    if (task.stepCount >= MAX_STEPS) {
      this.pendingScreenImage = null;
      this.setKv("foreground_task", null);
      await this.clearDeadmanAlarm();
      const msg = "Reached the 16-step safety limit. Tell me if you want me to continue.";
      this.pushHistory("vesta", "task", msg);
      this.broadcast(makeEnvelope("TASK_COMPLETE", { taskId: task.taskId, verified: false, summary: msg, spokenText: "Paused at step limit.", totalMs: Date.now() - task.startedAt }));
      await this.promoteNextOrIdle();
      return;
    }

    const abort = new AbortController();
    this.activeAbort = abort;
    task.lastActivityAt = Date.now();
    this.setKv("foreground_task", task);
    this.broadcast(makeEnvelope("STATE_UPDATE", { state: "PLANNING", taskId: task.taskId }));

    const imageForTurn = this.pendingScreenImage;
    this.pendingScreenImage = null;

    try {
      const decision = await decideNextStepWithFailover(
        task.command,
        this.getKv<ChatTurn[]>("history", []),
        task.observations,
        this.getLatestScreen(),
        task.stepCount,
        task.stuckCount ?? 0,
        this.getMemories(),
        this.getPlaybooks(),
        task.prePlanHint,
        this.env,
        imageForTurn,
        abort.signal
      );
      if (abort.signal.aborted) return;

      this.logAudit("DECISION", 0, `[${decision.tier}/${decision.provider}:${decision.latencyMs}ms] ${decision.status}: ${decision.spokenText.slice(0, 80)}`);

      if (decision.status === "done" || decision.status === "ask_user" || !decision.nextStep) {
        this.setKv("foreground_task", null);
        await this.clearDeadmanAlarm();
        this.pushHistory("vesta", "task", decision.finalAnswer);
        const allOk = task.observations.length === 0 || task.observations.every((o) => o.ok);
        this.broadcast(makeEnvelope("STEP_UPDATE", { taskId: task.taskId, stepId: `final_${task.stepCount}`, phase: "VERIFIED", title: decision.status === "ask_user" ? "Need your input" : "Completed", tier: decision.tier, provider: decision.provider, model: decision.model, latencyMs: decision.latencyMs, spokenText: decision.spokenText, detail: decision.finalAnswer }));
        this.broadcast(makeEnvelope("TASK_COMPLETE", { taskId: task.taskId, verified: decision.status === "done" && allOk, summary: decision.finalAnswer, spokenText: decision.spokenText, totalMs: Date.now() - task.startedAt }));
        await this.promoteNextOrIdle();
        return;
      }

      this.broadcast(makeEnvelope("STEP_UPDATE", { taskId: task.taskId, stepId: decision.nextStep.stepId, phase: "PLAN", title: decision.nextStep.title, driver: decision.nextStep.driver, tier: decision.tier, provider: decision.provider, model: decision.model, latencyMs: decision.latencyMs, spokenText: decision.spokenText, detail: decision.spokenText }));

      await this.executeOrDispatchStep(task, decision.nextStep, false);
    } catch (err) {
      if (isAbortLike(err) || abort.signal.aborted) return;
      this.setKv("foreground_task", null);
      await this.clearDeadmanAlarm();
      this.broadcast(makeEnvelope("STATE_UPDATE", { state: "ERROR", taskId: task.taskId }));
      this.broadcast(makeEnvelope("ERROR", { code: "LOOP_FAILED", message: err instanceof Error ? err.message : String(err) }));
      await this.promoteNextOrIdle();
    } finally {
      if (this.activeAbort === abort) this.activeAbort = null;
    }
  }

  private async executeOrDispatchStep(task: ActiveTask, step: PlannedStep, approved: boolean): Promise<void> {
    const fp = actionFingerprint(step);
    const fps = task.succeededFingerprints ?? [];
    if (IDEMPOTENT_ACTIONS.has(step.action) && fps.includes(fp)) {
      this.logAudit("STEP_DEDUP", 0, `Blocked duplicate action: ${fp.slice(0, 100)}`);
      task.observations.push({ stepId: step.stepId, title: step.title, driver: step.driver, action: step.action, ok: true, latencyMs: 0, detail: `ALREADY_DONE: "${step.title}" already succeeded earlier in this task. Do NOT repeat it — verify current state or return status="done".` });
      task.stepCount += 1;
      task.pendingStep = null;
      task.lastActivityAt = Date.now();
      this.setKv("foreground_task", task);
      await this.runLoopTick(task);
      return;
    }

    // Hard block against looping the exact same failed click_node/action!
    const failedFps = task.failedFingerprints ?? [];
    if (!ALLOW_RETRY_AFTER_FAIL.has(step.action) && failedFps.includes(fp)) {
      this.logAudit("FAIL_LOOP_BLOCKED", 0, `Blocked repeating failed step: ${fp.slice(0, 100)}`);
      task.observations.push({
        stepId: step.stepId,
        title: step.title,
        driver: step.driver,
        action: step.action,
        ok: false,
        latencyMs: 0,
        detail: `BLOCKED: "${step.title}" already failed on this screen. Do NOT repeat it — call read_screen, click_text, open_url (e.g. YouTube search URL), look_screen, or ask_user.`,
      });
      task.stuckCount = (task.stuckCount ?? 0) + 1;
      task.stepCount += 1;
      task.pendingStep = null;
      task.lastActivityAt = Date.now();
      this.setKv("foreground_task", task);
      await this.runLoopTick(task);
      return;
    }

    task.pendingStep = step;
    task.lastActivityAt = Date.now();
    this.setKv("foreground_task", task);

    if (step.riskTier === 2 && !approved) {
      await this.clearDeadmanAlarm();
      const approvalId = crypto.randomUUID();
      task.awaitingApprovalId = approvalId;
      this.setKv("foreground_task", task);
      this.broadcast(makeEnvelope("STATE_UPDATE", { state: "AWAITING_APPROVAL", taskId: task.taskId, spokenText: `Approval needed: ${step.title}` }));
      this.broadcast(makeEnvelope("APPROVAL_REQUIRED", { approvalId, taskId: task.taskId, stepId: step.stepId, riskTier: 2, title: step.title, action: step.action, params: step.params, reason: "Consequential action requires your biometric confirmation." }));
      return;
    }

    if (step.driver === "web" || step.driver === "github") {
      this.broadcast(makeEnvelope("STATE_UPDATE", { state: "ACTING", taskId: task.taskId }));
      const t0 = Date.now();
      let res: { ok: boolean; detail: string };
      try {
        res =
          step.driver === "web"
            ? step.action === "web_search"
              ? await runEdgeWebSearch(String(step.params.query ?? ""), this.env.TAVILY_API_KEY)
              : await runEdgeWebFetch(String(step.params.url ?? ""))
            : await runEdgeGitHubApi(step.params, this.env.GITHUB_TOKEN);
      } catch (err) {
        res = { ok: false, detail: err instanceof Error ? err.message : String(err) };
      }
      const latencyMs = Date.now() - t0;
      task.observations.push({ stepId: step.stepId, title: step.title, driver: step.driver, action: step.action, ok: res.ok, latencyMs, detail: res.detail });
      task.pendingStep = null;
      task.stepCount += 1;
      task.lastActivityAt = Date.now();
      this.setKv("foreground_task", task);
      this.broadcast(makeEnvelope("STEP_UPDATE", { taskId: task.taskId, stepId: step.stepId, phase: res.ok ? "VERIFIED" : "FAILED", title: step.title, driver: step.driver, latencyMs, detail: res.detail.slice(0, 360) }));
      await this.runLoopTick(task);
      return;
    }

    if (!this.hasClosedLoopClient()) {
      this.setKv("foreground_task", null);
      await this.clearDeadmanAlarm();
      this.broadcast(makeEnvelope("TASK_COMPLETE", { taskId: task.taskId, verified: false, summary: "No active Android client connected. Reconnect VESTA app and say resume.", totalMs: Date.now() - task.startedAt }));
      await this.promoteNextOrIdle();
      return;
    }

    this.broadcast(makeEnvelope("STATE_UPDATE", { state: "ACTING", taskId: task.taskId }));
    this.broadcast(makeEnvelope("ACTION_REQUEST", { taskId: task.taskId, stepId: step.stepId, driver: step.driver, action: step.action, params: step.params, riskTier: step.riskTier, verifyHint: step.verifyHint }));
    await this.armDeadmanAlarm();
  }

  async webSocketClose(): Promise<void> {
    let remaining = 0;
    for (const sock of this.ctx.getWebSockets()) {
      const meta = sock.deserializeAttachment() as SocketMeta | null;
      if (meta?.authenticated) remaining += 1;
    }
    if (remaining === 0) {
      this.activeAbort?.abort("ws_closed");
      this.activeAbort = null;
      this.pendingScreenImage = null;
    }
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
        version: "1.0.1",
        features: [
          "failed-action-blocker",
          "hedged-dual-vendor-race",
          "ack-and-state-sync",
          "fifo-command-intake",
          "deadman-alarm-watchdog",
          "sqlite-screen-state-ttl",
          "piggybacked-screen-snapshots",
          "stuck-loop-detector",
          "vesta-pure-live-barge-in",
        ],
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
    return new Response("VESTA | NECTRRA Edge Orchestrator v1.0.1", { status: 200 });
  },
} satisfies ExportedHandler<Env>;
