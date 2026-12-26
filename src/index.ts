import { DurableObject } from "cloudflare:workers";
import { makeEnvelope, type PlannedStep, type VestaEnvelope } from "./protocol";
import { listConfiguredProviders, planWithFailover, type RouterEnv } from "./router";

export interface Env extends RouterEnv {
  VESTA_SESSION: DurableObjectNamespace<VestaSessionDO>;
  VESTA_PAIRING_TOKEN: string;
}

interface SocketMeta {
  authenticated: boolean;
  deviceId: string;
}

interface PendingTask {
  taskId: string;
  command: string;
  steps: PlannedStep[];
  nextIndex: number;
}

function timingSafeEqualStr(a: string, b: string): boolean {
  const enc = new TextEncoder();
  const ab = enc.encode(a);
  const bb = enc.encode(b);
  if (ab.length !== bb.length) return false;
  let diff = 0;
  for (let i = 0; i < ab.length; i++) {
    diff |= ab[i] ^ bb[i];
  }
  return diff === 0;
}

export class VestaSessionDO extends DurableObject<Env> {
  private activeAbort: AbortController | null = null;
  private latestUiContext = "";
  private pendingApproval = new Map<string, { task: PendingTask; step: PlannedStep }>();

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
    `);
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

  private send(ws: WebSocket, envMsg: VestaEnvelope): void {
    try {
      ws.send(JSON.stringify(envMsg));
    } catch {
      // Socket closed before send completed
    }
  }

  async fetch(request: Request): Promise<Response> {
    if (request.headers.get("Upgrade")?.toLowerCase() !== "websocket") {
      return new Response("Expected WebSocket Upgrade", { status: 426 });
    }

    const pair = new WebSocketPair();
    const [client, server] = Object.values(pair);

    this.ctx.acceptWebSocket(server);
    server.serializeAttachment({ authenticated: false, deviceId: "" } satisfies SocketMeta);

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
    };

    if (envelope.type === "AUTH") {
      const token = String(envelope.payload?.token ?? "");
      const deviceId = String(envelope.payload?.deviceId ?? "android-primary");
      const expected = this.env.VESTA_PAIRING_TOKEN ?? "";

      if (!expected || !timingSafeEqualStr(token, expected)) {
        this.logAudit("AUTH_FAILED", 2, `Rejected pairing attempt from ${deviceId}`);
        this.send(ws, makeEnvelope("ERROR", { code: "UNAUTHORIZED", message: "Invalid pairing token" }));
        ws.close(1008, "Unauthorized");
        return;
      }

      ws.serializeAttachment({ authenticated: true, deviceId } satisfies SocketMeta);
      const providers = listConfiguredProviders(this.env);
      this.logAudit("AUTH_OK", 0, `Paired device: ${deviceId}`);
      this.send(
        ws,
        makeEnvelope("READY", {
          server: "vesta-core-edge",
          version: "0.1.0",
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
      this.pendingApproval.clear();
      this.logAudit("KILL_SWITCH", 1, "User triggered emergency stop");
      this.send(ws, makeEnvelope("STATE_UPDATE", { state: "STOPPED", reason: "kill_switch" }));
      return;
    }

    if (envelope.type === "INTERRUPT") {
      this.activeAbort?.abort("interrupt");
      this.activeAbort = null;
      this.logAudit("INTERRUPT", 0, String(envelope.payload?.note ?? "User interrupted task"));
      this.send(ws, makeEnvelope("STATE_UPDATE", { state: "LISTENING", reason: "user_interrupt" }));
      return;
    }

    if (envelope.type === "UI_TREE_DIFF") {
      this.latestUiContext = JSON.stringify(envelope.payload ?? {});
      return;
    }

    if (envelope.type === "APPROVAL_DECISION") {
      const approvalId = String(envelope.payload?.approvalId ?? "");
      const approved = Boolean(envelope.payload?.approved);
      const entry = this.pendingApproval.get(approvalId);
      if (!entry) return;
      this.pendingApproval.delete(approvalId);

      if (!approved) {
        this.logAudit("APPROVAL_DENIED", 2, entry.step.title);
        this.send(ws, makeEnvelope("STATE_UPDATE", { state: "IDLE", reason: "user_denied" }));
        this.send(
          ws,
          makeEnvelope("TASK_COMPLETE", {
            taskId: entry.task.taskId,
            verified: false,
            summary: `Cancelled before Tier-2 step: ${entry.step.title}`,
          })
        );
        return;
      }

      this.logAudit("APPROVAL_GRANTED", 2, entry.step.title);
      this.dispatchStep(ws, entry.task, entry.task.nextIndex, true);
      return;
    }

    if (envelope.type === "ACTION_RESULT") {
      const taskId = String(envelope.payload?.taskId ?? "");
      const stepId = String(envelope.payload?.stepId ?? "");
      const ok = Boolean(envelope.payload?.ok);
      this.send(
        ws,
        makeEnvelope("STEP_UPDATE", {
          taskId,
          stepId,
          phase: ok ? "VERIFIED" : "FAILED",
          latencyMs: Number(envelope.payload?.latencyMs ?? 0),
          detail: String(envelope.payload?.detail ?? ""),
        })
      );
      return;
    }

    if (envelope.type === "USER_COMMAND") {
      const command = String(envelope.payload?.command ?? "").trim();
      if (!command) {
        this.send(ws, makeEnvelope("ERROR", { code: "EMPTY_COMMAND", message: "Command is empty" }));
        return;
      }

      this.activeAbort?.abort("replaced");
      const abort = new AbortController();
      this.activeAbort = abort;

      const taskId = crypto.randomUUID();
      this.send(ws, makeEnvelope("STATE_UPDATE", { state: "PLANNING", taskId }));

      try {
        const plan = await planWithFailover(command, this.latestUiContext, this.env, abort.signal);
        if (abort.signal.aborted) return;

        this.logAudit("PLAN_CREATED", 0, `[${plan.tier}/${plan.provider}:${plan.model}] ${plan.objectiveSummary}`);
        this.send(
          ws,
          makeEnvelope("STEP_UPDATE", {
            taskId,
            stepId: "plan",
            phase: "PLAN",
            title: plan.objectiveSummary,
            tier: plan.tier,
            provider: plan.provider,
            model: plan.model,
            latencyMs: plan.latencyMs,
            detail: plan.responseMessage,
          })
        );

        const task: PendingTask = {
          taskId,
          command,
          steps: plan.steps,
          nextIndex: 0,
        };
        this.dispatchStep(ws, task, 0, false);
      } catch (err) {
        if (abort.signal.aborted) return;
        this.send(ws, makeEnvelope("STATE_UPDATE", { state: "ERROR", taskId }));
        this.send(
          ws,
          makeEnvelope("ERROR", {
            code: "PLAN_FAILED",
            message: err instanceof Error ? err.message : String(err),
          })
        );
      } finally {
        if (this.activeAbort === abort) this.activeAbort = null;
      }
    }
  }

  private dispatchStep(ws: WebSocket, task: PendingTask, startIdx: number, approvedCurrent: boolean): void {
    for (let i = startIdx; i < task.steps.length; i++) {
      const step = task.steps[i];
      if (step.riskTier === 2 && !(approvedCurrent && i === startIdx)) {
        const approvalId = crypto.randomUUID();
        task.nextIndex = i;
        this.pendingApproval.set(approvalId, { task, step });
        this.send(ws, makeEnvelope("STATE_UPDATE", { state: "AWAITING_APPROVAL", taskId: task.taskId }));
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
            reason: "Consequential action requires explicit user confirmation.",
          })
        );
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
      this.send(
        ws,
        makeEnvelope("STEP_UPDATE", {
          taskId: task.taskId,
          stepId: step.stepId,
          phase: "ACTION",
          title: step.title,
          driver: step.driver,
          riskTier: step.riskTier,
          latencyMs: 0,
        })
      );
    }

    this.send(ws, makeEnvelope("STATE_UPDATE", { state: "IDLE", taskId: task.taskId }));
    this.send(
      ws,
      makeEnvelope("TASK_COMPLETE", {
        taskId: task.taskId,
        verified: true,
        summary: `Dispatched ${task.steps.length} step(s) for: ${task.command.slice(0, 80)}`,
      })
    );
  }

  async webSocketClose(ws: WebSocket): Promise<void> {
    this.activeAbort?.abort("ws_closed");
    this.activeAbort = null;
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
        providers: providers.length ? providers : ["local-reflex"],
        timestamp: Date.now(),
      });
    }

    if (url.pathname === "/ws") {
      const sessionKey = url.searchParams.get("session") || "primary";
      const id = env.VESTA_SESSION.idFromName(sessionKey);
      return env.VESTA_SESSION.get(id).fetch(request);
    }

    return new Response("VESTA | NECTRRA Edge Orchestrator", { status: 200 });
  },
} satisfies ExportedHandler<Env>;
