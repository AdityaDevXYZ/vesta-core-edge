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
  pendingStep: PlannedStep | null;  
  awaitingApprovalId: string | null;  
  succeededFingerprints: string[];  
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
  return /aborted|newer_input|interrupt|kill_switch|preempted|modified|user_takeover|ws_closed/i.test(msg);  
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
      headers: { "User-Agent": "Mozilla/5.0 (Linux; Android 15) VESTA-NECTRA/0.9" },  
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
      { headers: { "User-Agent": "VESTA-NECTRA/0.9" } }  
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
    headers: { "User-Agent": "VESTA-NECTRA/0.9 (+personal-agent)" },  
  });  
  const target =  
    res.status >= 300 && res.status < 400 && res.headers.get("location")  
      ? new URL(res.headers.get("location")!, urlStr).toString()  
      : null;  
  const finalRes =  
    target && isSafePublicUrl(target)  
      ? await fetch(target, { redirect: "manual", headers: { "User-Agent": "VESTA-NECTRA/0.9 (+personal-agent)" } })  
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
    "User-Agent": "VESTA-NECTRA/0.9",  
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
  private arbiterAbort: AbortController | null = null;  
  private parallelTasks = new Map<string, ParallelTask>();  
  private parallelAborts = new Map<string, AbortController>();  
  private latestUiContext = "";  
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
    this.setKv("recent_commands", recent.slice(-50));  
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

  private emitMemorySnapshot(ws: WebSocket, replyToId?: string): void {  
    const recentAudit = this.ctx.storage.sql  
      .exec("SELECT id, created_at, event_type, risk_tier, summary FROM audit_log ORDER BY created_at DESC LIMIT 25")  
      .toArray();  
    this.send(  
      ws,  
      makeEnvelope(  
        "MEMORY_SNAPSHOT",  
        {  
          memories: this.getMemories(),  
          playbooks: this.getPlaybooks(),  
          recentAudit,  
        },  
        replyToId  
      )  
    );  
  }  

  private pushHistory(role: "user" | "vesta", lane: "chat" | "task", text: string): void {  
    const hist = this.getKv<ChatTurn[]>("history", []);  
    hist.push({ role, lane, text: text.slice(0, 600) });  
    this.setKv("history", hist.slice(-14));  
  }  

  private expireStaleTaskIfNeeded(ws: WebSocket, notify: boolean): void {  
    const fg = this.getKv<ActiveTask | null>("foreground_task", null);  
    if (!fg || fg.awaitingApprovalId) return;  
    if (Date.now() - (fg.lastActivityAt || fg.startedAt) <= STALE_TASK_TTL_MS) return;  

    this.activeAbort?.abort("stale_expired");  
    this.activeAbort = null;  
    this.pendingScreenImage = null;  
    fg.pendingStep = null;  
    const paused = this.getKv<ActiveTask[]>("paused_tasks", []);  
    paused.push(fg);  
    this.setKv("paused_tasks", paused.slice(-3));  
    this.setKv("foreground_task", null);  
    this.logAudit("TASK_STALE_PAUSED", 0, `Auto-paused stale task: ${fg.title}`);  
    this.emitQueueUpdate(ws);  
    if (notify) {  
      this.send(ws, makeEnvelope("CHAT_REPLY", { text: `Paused idle task "${fg.title}". Say "resume" to continue.`, spokenText: "Paused your idle previous task.", spokenSummary: "Paused your idle previous task.", mode: "STALE_PAUSED" }));  
    }  
  }  

  private pauseForegroundTask(ws: WebSocket, reason: string, userMessage: string, spoken: string): void {  
    const fg = this.getKv<ActiveTask | null>("foreground_task", null);  
    if (!fg) return;  
    this.activeAbort?.abort(reason);  
    this.activeAbort = null;  
    this.pendingScreenImage = null;  
    fg.pendingStep = null;  
    fg.awaitingApprovalId = null;  
    const paused = this.getKv<ActiveTask[]>("paused_tasks", []);  
    paused.push(fg);  
    this.setKv("paused_tasks", paused.slice(-3));  
    this.setKv("foreground_task", null);  
    this.logAudit("USER_TAKEOVER", 0, `${reason}: ${fg.title}`);  
    this.emitQueueUpdate(ws);  
    this.send(ws, makeEnvelope("STATE_UPDATE", { state: "IDLE", spokenText: spoken }));  
    this.send(ws, makeEnvelope("CHAT_REPLY", { text: userMessage, spokenText: spoken, spokenSummary: spoken, mode: "USER_TAKEOVER" }));  
  }  

  private buildSummary(): ActiveSummary {  
    const fg = this.getKv<ActiveTask | null>("foreground_task", null);  
    const queue = this.getKv<QueuedTask[]>("task_queue", []);  
    const paused = this.getKv<ActiveTask[]>("paused_tasks", []);  
    return {  
      hasForeground: Boolean(fg),  
      foregroundCommand: fg?.command ?? "",  
      foregroundStepCount: fg?.stepCount ?? 0,  
      queuedCount: queue.length,  
      pausedCount: paused.length,  
      parallelCommands: [...this.parallelTasks.values()].map((p) => p.title),  
    };  
  }  

  private emitQueueUpdate(ws: WebSocket): void {  
    const fg = this.getKv<ActiveTask | null>("foreground_task", null);  
    const queue = this.getKv<QueuedTask[]>("task_queue", []);  
    const paused = this.getKv<ActiveTask[]>("paused_tasks", []);  
    this.send(  
      ws,  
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

  private send(ws: WebSocket, msg: VestaEnvelope): void {  
    try {  
      ws.send(JSON.stringify(msg));  
    } catch {  
      // Socket closed  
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
        this.send(ws, makeEnvelope("ERROR", { code: "BAD_JSON", message: "Invalid JSON envelope" }));  
        return;  
      }  

      if (envelope.type === "PING") {  
        this.send(ws, makeEnvelope("PONG", { ok: true, serverTime: Date.now() }, envelope.id));  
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
            version: "0.9.0",  
            activeTier: providers.length ? "T1" : "T0",  
            providers: providers.length ? providers : ["local-reflex"],  
            memoryCount: this.getMemories().length,  
            playbookCount: this.getPlaybooks().length,  
          })  
        );  
        this.expireStaleTaskIfNeeded(ws, false);  
        this.emitQueueUpdate(ws);  
        return;  
      }  

      if (!meta.authenticated) {  
        this.send(ws, makeEnvelope("ERROR", { code: "AUTH_REQUIRED", message: "Send AUTH first" }));  
        return;  
      }  

      if (envelope.type === "KILL_SWITCH") {  
        this.cancelAll(ws, "Emergency stop triggered.");  
        return;  
      }  

      if (envelope.type === "REQUEST_LIVE_TOKEN") {  
        const result = await mintGeminiLiveToken(this.env.GEMINI_API_KEY);  
        this.logAudit("LIVE_TOKEN", 0, result.ok ? "Minted ephemeral gemini-live-1 token" : String(result.error));  
        this.send(ws, makeEnvelope("LIVE_TOKEN", result, envelope.id));  
        return;  
      }  

      if (envelope.type === "LIST_MEMORY") {  
        this.emitMemorySnapshot(ws, envelope.id);  
        return;  
      }  
      if (envelope.type === "UPSERT_MEMORY") {  
        this.saveMemory({  
          category: String(envelope.payload?.category ?? "fact"),  
          key: String(envelope.payload?.key ?? ""),  
          value: String(envelope.payload?.value ?? ""),  
        });  
        this.emitMemorySnapshot(ws, envelope.id);  
        return;  
      }  
      if (envelope.type === "DELETE_MEMORY") {  
        this.deleteMemory(String(envelope.payload?.key ?? ""));  
        this.emitMemorySnapshot(ws, envelope.id);  
        return;  
      }  
      if (envelope.type === "UPSERT_PLAYBOOK") {  
        this.savePlaybook({  
          id: envelope.payload?.id ? String(envelope.payload.id) : undefined,  
          app: String(envelope.payload?.app ?? "general"),  
          rule: String(envelope.payload?.rule ?? ""),  
        });  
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
        this.arbiterAbort?.abort("interrupt");  
        this.arbiterAbort = null;  
        this.logAudit("INTERRUPT", 0, String(envelope.payload?.note ?? "User interrupted"));  
        this.send(ws, makeEnvelope("STATE_UPDATE", { state: "LISTENING", reason: "user_interrupt", spokenText: "Listening." }));  
        return;  
      }  

      if (envelope.type === "USER_TAKEOVER") {  
        const toPkg = String(envelope.payload?.toPackage ?? "another app");  
        const fg = this.getKv<ActiveTask | null>("foreground_task", null);  
        if (fg && !fg.awaitingApprovalId) {  
          if (!fg.targetPackage || toPkg !== fg.targetPackage) {  
            this.pauseForegroundTask(  
              ws,  
              "user_takeover",  
              `Looks like you switched away from "${fg.title}". I paused it safely — say "resume" if you want me to finish it, or tell me what's next.`,  
              "Paused that task since you switched apps."  
            );  
          }  
        }  
        return;  
      }  

      if (envelope.type === "UI_TREE_DIFF") {  
        this.latestUiContext = String(envelope.payload?.screen ?? JSON.stringify(envelope.payload ?? {})).slice(0, 5_000);  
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
          this.logAudit("APPROVAL_DENIED", 2, step.title);  
          const msg = `Cancelled before Tier-2 action: ${step.title}.`;  
          this.pushHistory("vesta", "task", msg);  
          this.send(ws, makeEnvelope("TASK_COMPLETE", { taskId: task.taskId, verified: false, summary: msg, spokenText: "Cancelled.", totalMs: Date.now() - task.startedAt }));  
          await this.promoteNextOrIdle(ws, meta.supportsClosedLoop);  
          return;  
        }  

        this.logAudit("APPROVAL_GRANTED", 2, step.title);  
        this.setKv("foreground_task", task);  
        await this.executeOrDispatchStep(ws, task, step, true, meta.supportsClosedLoop);  
        return;  
      }  

      if (envelope.type === "ACTION_RESULT") {  
        const task = this.getKv<ActiveTask | null>("foreground_task", null);  
        if (!task) return;  
        const taskId = String(envelope.payload?.taskId ?? "");  
        if (taskId && taskId !== task.taskId) return;  
        const step = task.pendingStep;  
        if (!step) return;  
        const stepId = String(envelope.payload?.stepId ?? "");  
        if (stepId && stepId !== step.stepId) return;  

        const ok = Boolean(envelope.payload?.ok);  
        const latencyMs = Number(envelope.payload?.latencyMs ?? 0);  
        const detail = String(envelope.payload?.detail ?? "");  
        const activePkg = String(envelope.payload?.activePackage ?? "");  
        const img = typeof envelope.payload?.imageBase64 === "string" ? envelope.payload.imageBase64 : "";  

        if (activePkg && activePkg !== "com.nectra.vesta" && (step.action === "open_app" || !task.targetPackage)) {  
          task.targetPackage = activePkg;  
        }  
        if (step.action === "read_screen" && ok) this.latestUiContext = detail.slice(0, 5_000);  
        this.pendingScreenImage = step.action === "look_screen" && ok && img && img.length <= 450_000 ? img : null;  

        if (ok && IDEMPOTENT_ACTIONS.has(step.action)) {  
          const fp = actionFingerprint(step);  
          const fps = task.succeededFingerprints ?? [];  
          if (!fps.includes(fp)) fps.push(fp);  
          task.succeededFingerprints = fps.slice(-20);  
        }  

        task.observations.push({ stepId: step.stepId, title: step.title, driver: step.driver, action: step.action, ok, latencyMs, detail: detail.slice(0, 5_000) });  
        task.pendingStep = null;  
        task.stepCount += 1;  
        task.lastActivityAt = Date.now();  
        this.setKv("foreground_task", task);  

        this.send(ws, makeEnvelope("STEP_UPDATE", { taskId: task.taskId, stepId: step.stepId, phase: ok ? "VERIFIED" : "FAILED", title: step.title, driver: step.driver, riskTier: step.riskTier, latencyMs, detail: detail.slice(0, 360) }));  

        await this.runLoopTick(ws, task, meta.supportsClosedLoop);  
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
          this.logAudit("DEDUP_DROPPED", 0, `Skipped duplicate: ${command.slice(0, 90)}`);  
          return;  
        }  

        const rawCandidates = envelope.payload?.candidates;  
        const speechCandidates = Array.isArray(rawCandidates)  
          ? rawCandidates.map((c) => String(c ?? "").trim()).filter(Boolean).slice(0, 3)  
          : [];  
        this.expireStaleTaskIfNeeded(ws, false);  
        await this.handleUserInput(ws, command, meta.supportsClosedLoop, speechCandidates, interruptedContext);  
      }  
    } catch (err) {  
      if (isAbortLike(err)) return;  
      const msg = err instanceof Error ? err.message : String(err);  
      this.logAudit("SOCKET_GUARD", 1, msg);  
      this.send(ws, makeEnvelope("CHAT_REPLY", { text: `Hit a temporary error (${msg.slice(0, 140)}). Connection is still live.`, spokenText: "Sorry, hit a quick snag. Please try again.", spokenSummary: "Sorry, hit a quick snag.", mode: "ERROR_RECOVERED", provider: "error-guard", latencyMs: 0 }));  
      this.send(ws, makeEnvelope("STATE_UPDATE", { state: "IDLE" }));  
    }  
  }  

  private cancelAll(ws: WebSocket, reason: string): void {  
    this.activeAbort?.abort("kill_switch");  
    this.activeAbort = null;  
    this.arbiterAbort?.abort("kill_switch");  
    this.arbiterAbort = null;  
    for (const ac of this.parallelAborts.values()) ac.abort("kill_switch");  
    this.parallelAborts.clear();  
    this.parallelTasks.clear();  
    this.pendingScreenImage = null;  
    this.setKv("foreground_task", null);  
    this.setKv("task_queue", []);  
    this.setKv("paused_tasks", []);  
    this.logAudit("KILL_SWITCH", 1, reason);  
    this.emitQueueUpdate(ws);  
    this.send(ws, makeEnvelope("STATE_UPDATE", { state: "STOPPED", reason: "kill_switch", spokenText: "Stopped." }));  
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
      pendingStep: null,  
      awaitingApprovalId: null,  
      succeededFingerprints: [],  
      observations: [],  
      startedAt: now,  
    };  
  }  

  private async handleUserInput(  
    ws: WebSocket,  
    input: string,  
    supportsClosedLoop: boolean,  
    speechCandidates: string[] = [],  
    interruptedContext: InterruptedContext | null = null  
  ): Promise<void> {  
    this.arbiterAbort?.abort("newer_input");  
    const arbiterAbort = new AbortController();  
    this.arbiterAbort = arbiterAbort;  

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
      arbiterAbort.signal,  
      speechCandidates,  
      interruptedContext  
    );  
    if (arbiterAbort.signal.aborted) return;  

    this.logAudit("ARBITER", 0, `[${decision.mode}/${decision.provider}] ${interruptedContext?.wasSpeaking ? "(BARGE-IN) " : ""}${input.slice(0, 80)}`);  

    if (decision.mode === "CANCEL_ALL") {  
      this.cancelAll(ws, "User requested cancel all.");  
      this.send(ws, makeEnvelope("CHAT_REPLY", { text: "Stopped all active and queued tasks.", spokenText: "Stopped.", spokenSummary: "Stopped.", mode: "CANCEL_ALL", latencyMs: decision.latencyMs, provider: decision.provider }));  
      return;  
    }  

    if (decision.mode === "REMEMBER_OR_CORRECT") {  
      if (decision.memoryItem) this.saveMemory(decision.memoryItem);  
      if (decision.playbookItem) this.savePlaybook(decision.playbookItem);  
      const reply = decision.reply || "Got it — I've saved that so I remember it next time.";  
      const spoken = decision.spokenText || "Saved to memory.";  
      this.pushHistory("user", "chat", input);  
      this.pushHistory("vesta", "chat", reply);  
      this.send(ws, makeEnvelope("CHAT_REPLY", { text: reply, spokenText: spoken, spokenSummary: spoken, mode: "REMEMBER_OR_CORRECT", latencyMs: decision.latencyMs, provider: decision.provider }));  
      return;  
    }  

    if (decision.mode === "CHAT_ONLY" || decision.mode === "CHAT_PARALLEL") {  
      this.pushHistory("user", "chat", input);  
      try {  
        const chatRes = await chatWithFailover(input, summary, history, memories, this.env, arbiterAbort.signal, speechCandidates, interruptedContext);  
        if (arbiterAbort.signal.aborted) return;  
        this.pushHistory("vesta", "chat", chatRes.reply);  
        this.send(ws, makeEnvelope("CHAT_REPLY", { text: chatRes.reply, spokenText: chatRes.spokenText, spokenSummary: chatRes.spokenSummary, mode: decision.mode, runningParallelWithTask: decision.mode === "CHAT_PARALLEL", provider: chatRes.provider, model: chatRes.model, tier: chatRes.tier, latencyMs: chatRes.latencyMs }));  
      } catch (err) {  
        if (isAbortLike(err) || arbiterAbort.signal.aborted) return;  
        const msg = err instanceof Error ? err.message : String(err);  
        this.send(ws, makeEnvelope("CHAT_REPLY", { text: `All AI pools are momentarily busy (${msg.slice(0, 100)}). Please ask again in a few seconds.`, spokenText: "AI pools are busy — try again in a second.", spokenSummary: "AI pools are busy.", mode: decision.mode, provider: "error-guard", latencyMs: 0 }));  
      }  
      return;  
    }  

    if (decision.mode === "RUN_PARALLEL" && decision.parallelTool) {  
      const pTask: ParallelTask = { taskId: crypto.randomUUID(), title: decision.taskTitle || input.slice(0, 42), command: input, startedAt: Date.now() };  
      this.pushHistory("user", "task", input);  
      const reply = decision.reply || `Running "${pTask.title}" in parallel while your screen task continues.`;  
      const spoken = decision.spokenText || "Running that in parallel.";  
      this.send(ws, makeEnvelope("CHAT_REPLY", { text: reply, spokenText: spoken, spokenSummary: spoken, mode: "RUN_PARALLEL", provider: decision.provider, latencyMs: decision.latencyMs }));  
      void this.runParallelServerTask(ws, pTask, decision.parallelTool);  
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
      const reply = decision.reply || `Finishing your current task first — I'm pre-planning "${qTask.title}" and will run it right after.`;  
      const spoken = decision.spokenText || "Queued behind current task.";  
      this.pushHistory("vesta", "chat", reply);  
      this.emitQueueUpdate(ws);  
      this.send(ws, makeEnvelope("CHAT_REPLY", { text: reply, spokenText: spoken, spokenSummary: spoken, mode: "QUEUE_AFTER_A", provider: decision.provider, latencyMs: decision.latencyMs }));  
      void this.prePlanQueuedTask(ws, qTask.taskId, input);  
      return;  
    }  

    if (decision.mode === "PREEMPT_PAUSE_A") {  
      const fg = this.getKv<ActiveTask | null>("foreground_task", null);  
      if (fg) {  
        this.activeAbort?.abort("preempted");  
        this.activeAbort = null;  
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
      this.emitQueueUpdate(ws);  
      const reply = decision.reply || `Paused previous task. Handling "${newTask.title}" now.`;  
      const spoken = decision.spokenText || "Switching to urgent task.";  
      this.send(ws, makeEnvelope("CHAT_REPLY", { text: reply, spokenText: spoken, spokenSummary: spoken, mode: "PREEMPT_PAUSE_A", latencyMs: decision.latencyMs }));  
      await this.runLoopTick(ws, newTask, supportsClosedLoop);  
      return;  
    }  

    if (decision.mode === "MODIFY_ACTIVE") {  
      const fg = this.getKv<ActiveTask | null>("foreground_task", null);  
      if (fg) {  
        this.activeAbort?.abort("modified");  
        this.activeAbort = null;  
        fg.command = `${fg.command} (UPDATED INSTRUCTION: ${input})`;  
        fg.pendingStep = null;  
        fg.lastActivityAt = Date.now();  
        this.setKv("foreground_task", fg);  
        this.pushHistory("user", "task", input);  
        const reply = decision.reply || "Updated the active task.";  
        const spoken = decision.spokenText || "Adjusting current task.";  
        this.send(ws, makeEnvelope("CHAT_REPLY", { text: reply, spokenText: spoken, spokenSummary: spoken, mode: "MODIFY_ACTIVE", latencyMs: decision.latencyMs }));  
        await this.runLoopTick(ws, fg, supportsClosedLoop);  
        return;  
      }  
    }  

    if (decision.mode === "RESUME_PAUSED") {  
      const paused = this.getKv<ActiveTask[]>("paused_tasks", []);  
      const restored = paused.pop();  
      this.setKv("paused_tasks", paused);  
      if (restored) {  
        restored.lastActivityAt = Date.now();  
        restored.succeededFingerprints = restored.succeededFingerprints ?? [];  
        this.setKv("foreground_task", restored);  
        this.emitQueueUpdate(ws);  
        this.send(ws, makeEnvelope("CHAT_REPLY", { text: `Resuming "${restored.title}".`, spokenText: "Resuming task.", spokenSummary: "Resuming task.", mode: "RESUME_PAUSED", latencyMs: decision.latencyMs }));  
        await this.runLoopTick(ws, restored, supportsClosedLoop);  
        return;  
      }  
    }  

    const task = this.makeActiveTask(crypto.randomUUID(), decision.taskTitle || input.slice(0, 44), input);  
    this.setKv("foreground_task", task);  
    this.pushHistory("user", "task", input);  
    this.emitQueueUpdate(ws);  
    await this.runLoopTick(ws, task, supportsClosedLoop);  
  }  

  private async prePlanQueuedTask(ws: WebSocket, taskId: string, command: string): Promise<void> {  
    try {  
      const hint = await prePlanTaskWithFailover(command, this.getPlaybooks(), this.getMemories(), this.env);  
      if (!hint) return;  
      const queue = this.getKv<QueuedTask[]>("task_queue", []);  
      const target = queue.find((q) => q.taskId === taskId);  
      if (!target) return;  
      target.prePlanHint = hint;  
      target.prePlanReady = true;  
      this.setKv("task_queue", queue);  
      this.emitQueueUpdate(ws);  
    } catch {  
      // Non-fatal  
    }  
  }  

  private async runParallelServerTask(  
    ws: WebSocket,  
    pTask: ParallelTask,  
    tool: NonNullable<Awaited<ReturnType<typeof arbitrateInputWithFailover>>["parallelTool"]>  
  ): Promise<void> {  
    const ac = new AbortController();  
    this.parallelTasks.set(pTask.taskId, pTask);  
    this.parallelAborts.set(pTask.taskId, ac);  
    this.emitQueueUpdate(ws);  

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
      this.send(ws, makeEnvelope("CHAT_REPLY", { text: `${pTask.title}\n\n${summaryChat.reply}`, spokenText: `Finished ${pTask.title}. ${summaryChat.spokenText}`.slice(0, 2200), spokenSummary: `Finished ${pTask.title}. ${summaryChat.spokenSummary}`.slice(0, 240), mode: "RUN_PARALLEL_RESULT", latencyMs: Date.now() - pTask.startedAt, provider: summaryChat.provider }));  
    } catch (err) {  
      if (!isAbortLike(err) && !ac.signal.aborted) {  
        this.send(ws, makeEnvelope("CHAT_REPLY", { text: `Parallel task "${pTask.title}" failed: ${err instanceof Error ? err.message : String(err)}`, spokenText: "Parallel task failed.", spokenSummary: "Parallel task failed.", mode: "RUN_PARALLEL_RESULT" }));  
      }  
    } finally {  
      this.parallelTasks.delete(pTask.taskId);  
      this.parallelAborts.delete(pTask.taskId);  
      this.emitQueueUpdate(ws);  
    }  
  }  

  private async promoteNextOrIdle(ws: WebSocket, supportsClosedLoop: boolean): Promise<void> {  
    try {  
      const queue = this.getKv<QueuedTask[]>("task_queue", []);  
      const next = queue.shift();  
      if (next) {  
        this.setKv("task_queue", queue);  
        const active = this.makeActiveTask(next.taskId, next.title, next.command, next.prePlanHint);  
        this.setKv("foreground_task", active);  
        this.emitQueueUpdate(ws);  
        this.send(ws, makeEnvelope("CHAT_REPLY", { text: `Starting queued task now: "${next.title}".`, spokenText: `Now starting ${next.title}.`, spokenSummary: `Now starting ${next.title}.`, mode: "QUEUE_PROMOTED" }));  
        await this.runLoopTick(ws, active, supportsClosedLoop);  
        return;  
      }  

      const paused = this.getKv<ActiveTask[]>("paused_tasks", []);  
      this.emitQueueUpdate(ws);  
      if (paused.length > 0) {  
        this.send(ws, makeEnvelope("CHAT_REPLY", { text: `You still have "${paused[paused.length - 1].title}" paused. Say "resume" whenever you want me to finish it.`, spokenText: "Say resume to finish your paused task.", spokenSummary: "Say resume to finish your paused task.", mode: "PAUSED_REMINDER" }));  
      }  
      this.send(ws, makeEnvelope("STATE_UPDATE", { state: "IDLE" }));  
    } catch {  
      this.send(ws, makeEnvelope("STATE_UPDATE", { state: "IDLE" }));  
    }  
  }  

  private async runLoopTick(ws: WebSocket, task: ActiveTask, supportsClosedLoop: boolean): Promise<void> {  
    if (task.stepCount >= MAX_STEPS) {  
      this.pendingScreenImage = null;  
      this.setKv("foreground_task", null);  
      const msg = "Reached the 16-step safety limit. Tell me if you want me to continue.";  
      this.pushHistory("vesta", "task", msg);  
      this.send(ws, makeEnvelope("TASK_COMPLETE", { taskId: task.taskId, verified: false, summary: msg, spokenText: "Paused at step limit.", totalMs: Date.now() - task.startedAt }));  
      await this.promoteNextOrIdle(ws, supportsClosedLoop);  
      return;  
    }  

    const abort = new AbortController();  
    this.activeAbort = abort;  
    task.lastActivityAt = Date.now();  
    this.setKv("foreground_task", task);  
    this.send(ws, makeEnvelope("STATE_UPDATE", { state: "PLANNING", taskId: task.taskId }));  

    const imageForTurn = this.pendingScreenImage;  
    this.pendingScreenImage = null;  

    try {  
      const decision = await decideNextStepWithFailover(  
        task.command,  
        this.getKv<ChatTurn[]>("history", []),  
        task.observations,  
        this.latestUiContext,  
        task.stepCount,  
        this.getMemories(),  
        this.getPlaybooks(),  
        task.prePlanHint,  
        this.env,  
        imageForTurn,  
        abort.signal  
      );  
      if (abort.signal.aborted) return;  

      this.logAudit("DECISION", 0, `[${decision.tier}/${decision.provider}:${decision.model}] ${decision.status}: ${decision.spokenText}`);  

      if (decision.status === "done" || decision.status === "ask_user" || !decision.nextStep) {  
        this.setKv("foreground_task", null);  
        this.pushHistory("vesta", "task", decision.finalAnswer);  
        const allOk = task.observations.length === 0 || task.observations.every((o) => o.ok);  
        this.send(ws, makeEnvelope("STEP_UPDATE", { taskId: task.taskId, stepId: `final_${task.stepCount}`, phase: "VERIFIED", title: decision.status === "ask_user" ? "Need your input" : "Completed", tier: decision.tier, provider: decision.provider, model: decision.model, latencyMs: decision.latencyMs, spokenText: decision.spokenText, detail: decision.finalAnswer }));  
        this.send(ws, makeEnvelope("TASK_COMPLETE", { taskId: task.taskId, verified: decision.status === "done" && allOk, summary: decision.finalAnswer, spokenText: decision.spokenText, totalMs: Date.now() - task.startedAt }));  
        await this.promoteNextOrIdle(ws, supportsClosedLoop);  
        return;  
      }  

      this.send(ws, makeEnvelope("STEP_UPDATE", { taskId: task.taskId, stepId: decision.nextStep.stepId, phase: "PLAN", title: decision.nextStep.title, driver: decision.nextStep.driver, tier: decision.tier, provider: decision.provider, model: decision.model, latencyMs: decision.latencyMs, spokenText: decision.spokenText, detail: decision.spokenText }));  

      await this.executeOrDispatchStep(ws, task, decision.nextStep, false, supportsClosedLoop);  
    } catch (err) {  
      if (isAbortLike(err) || abort.signal.aborted) return;  
      this.setKv("foreground_task", null);  
      this.send(ws, makeEnvelope("STATE_UPDATE", { state: "ERROR", taskId: task.taskId }));  
      this.send(ws, makeEnvelope("ERROR", { code: "LOOP_FAILED", message: err instanceof Error ? err.message : String(err) }));  
      await this.promoteNextOrIdle(ws, supportsClosedLoop);  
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
    const fp = actionFingerprint(step);  
    const fps = task.succeededFingerprints ?? [];  
    if (IDEMPOTENT_ACTIONS.has(step.action) && fps.includes(fp)) {  
      this.logAudit("STEP_DEDUP", 0, `Blocked duplicate action: ${fp.slice(0, 100)}`);  
      task.observations.push({ stepId: step.stepId, title: step.title, driver: step.driver, action: step.action, ok: true, latencyMs: 0, detail: `ALREADY_DONE: "${step.title}" already succeeded earlier in this task. Do NOT repeat it — verify current state or return status="done".` });  
      task.stepCount += 1;  
      task.pendingStep = null;  
      task.lastActivityAt = Date.now();  
      this.setKv("foreground_task", task);  
      await this.runLoopTick(ws, task, supportsClosedLoop);  
      return;  
    }  

    task.pendingStep = step;  
    task.lastActivityAt = Date.now();  
    this.setKv("foreground_task", task);  

    if (step.riskTier === 2 && !approved) {  
      const approvalId = crypto.randomUUID();  
      task.awaitingApprovalId = approvalId;  
      this.setKv("foreground_task", task);  
      this.send(ws, makeEnvelope("STATE_UPDATE", { state: "AWAITING_APPROVAL", taskId: task.taskId, spokenText: `Approval needed: ${step.title}` }));  
      this.send(ws, makeEnvelope("APPROVAL_REQUIRED", { approvalId, taskId: task.taskId, stepId: step.stepId, riskTier: 2, title: step.title, action: step.action, params: step.params, reason: "Consequential action requires your biometric confirmation." }));  
      return;  
    }  

    if (step.driver === "web" || step.driver === "github") {  
      this.send(ws, makeEnvelope("STATE_UPDATE", { state: "ACTING", taskId: task.taskId }));  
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
      this.send(ws, makeEnvelope("STEP_UPDATE", { taskId: task.taskId, stepId: step.stepId, phase: res.ok ? "VERIFIED" : "FAILED", title: step.title, driver: step.driver, latencyMs, detail: res.detail.slice(0, 360) }));  
      await this.runLoopTick(ws, task, supportsClosedLoop);  
      return;  
    }  

    if (!supportsClosedLoop) {  
      this.setKv("foreground_task", null);  
      this.send(ws, makeEnvelope("TASK_COMPLETE", { taskId: task.taskId, verified: false, summary: "Update VESTA Android app to v0.9 to run this action.", totalMs: Date.now() - task.startedAt }));  
      await this.promoteNextOrIdle(ws, false);  
      return;  
    }  

    this.send(ws, makeEnvelope("STATE_UPDATE", { state: "ACTING", taskId: task.taskId }));  
    this.send(ws, makeEnvelope("ACTION_REQUEST", { taskId: task.taskId, stepId: step.stepId, driver: step.driver, action: step.action, params: step.params, riskTier: step.riskTier, verifyHint: step.verifyHint }));  
  }  

  async webSocketClose(): Promise<void> {  
    this.activeAbort?.abort("ws_closed");  
    this.arbiterAbort?.abort("ws_closed");  
    for (const ac of this.parallelAborts.values()) ac.abort("ws_closed");  
    this.parallelAborts.clear();  
    this.parallelTasks.clear();  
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
        version: "0.9.0",  
        features: [  
          "vesta-pure-live-barge-in",  
          "memory-playbook-manager",  
          "set-of-marks-vision",  
          "settle-detection",  
          "idempotency-dedup",  
          "action-fingerprint-guard",  
          "deep-os-tools",  
          "persistent-spine",  
          "dual-lane-chat",  
          "multitask-queue",  
          "full-spoken-answers",  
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
    return new Response("VESTA | NECTRA Edge Orchestrator v0.9", { status: 200 });  
  },  
} satisfies ExportedHandler<Env>;
