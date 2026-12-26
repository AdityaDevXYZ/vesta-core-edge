import { DurableObject } from "cloudflare:workers";
import { makeEnvelope, type PlannedStep, type VestaEnvelope } from "./protocol";
import {
  listConfiguredProviders,
  planWithFailover,
  synthesizeWithFailover,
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
  initialMessage: string;
  steps: PlannedStep[];
  currentIndex: number;
  awaitingApprovalId: string | null;
  observations: StepObservation[];
  startedAt: number;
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

  private getActiveTask(): ActiveTask | null {
    const rows = this.ctx.storage.sql.exec("SELECT v FROM kv WHERE k = 'active_task'").toArray();
    const row = rows[0] as { v?: string } | undefined;
    if (!row?.v) return null;
    try {
      return JSON.parse(row.v) as ActiveTask;
    } catch {
      return null;
    }
  }

  private saveActiveTask(task: ActiveTask | null): void {
    if (!task) {
      this.ctx.storage.sql.exec("DELETE FROM kv WHERE k = 'active_task'");
      return;
    }
    this.ctx.storage.sql.exec(
      "INSERT OR REPLACE INTO kv (k, v) VALUES ('active_task', ?)",
      JSON.stringify(task)
    );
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

      ws.serializeAttachment({
        authenticated: true,
        deviceId,
        supportsClosedLoop,
      } satisfies SocketMeta);

      const providers = listConfiguredProviders(this.env);
      this.logAudit("AUTH_OK", 0, `Paired device: ${deviceId} (closedLoop=${supportsClosedLoop})`);
      this.send(
        ws,
        makeEnvelope("READY", {
          server: "vesta-core-edge",
          version: "0.2.0",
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
      this.saveActiveTask(null);
      this.logAudit("KILL_SWITCH", 1, "User triggered emergency stop");
      this.send(ws, makeEnvelope("STATE_UPDATE", { state: "STOPPED", reason: "kill_switch" }));
      return;
    }

    if (envelope.type === "INTERRUPT") {
      this.activeAbort?.abort("interrupt");
      this.activeAbort = null;
      this.saveActiveTask(null);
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
      const task = this.getActiveTask();
      if (!task || task.awaitingApprovalId !== approvalId) return;

      const step = task.steps[task.currentIndex];
      task.awaitingApprovalId = null;

      if (!approved) {
        this.saveActiveTask(null);
        this.logAudit("APPROVAL_DENIED", 2, step?.title ?? "step");
        this.send(ws, makeEnvelope("STATE_UPDATE", { state: "IDLE", reason: "user_denied" }));
        this.send(
          ws,
          makeEnvelope("TASK_COMPLETE", {
            taskId: task.taskId,
            verified: false,
            summary: `Cancelled before Tier-2 step: ${step?.title ?? "action"}.`,
            totalMs: Date.now() - task.startedAt,
          })
        );
        return;
      }

      this.logAudit("APPROVAL_GRANTED", 2, step?.title ?? "step");
      this.saveActiveTask(task);
      this.dispatchCurrentStep(ws, task, true);
      return;
    }

    if (envelope.type === "ACTION_RESULT") {
      const task = this.getActiveTask();
      if (!task) return;

      const taskId = String(envelope.payload?.taskId ?? "");
      const stepId = String(envelope.payload?.stepId ?? "");
      if (taskId && taskId !== task.taskId) return;

      const step = task.steps[task.currentIndex];
      if (!step || (stepId && step.stepId !== stepId)) return;

      const ok = Boolean(envelope.payload?.ok);
      const latencyMs = Number(envelope.payload?.latencyMs ?? 0);
      const detail = String(envelope.payload?.detail ?? "");

      task.observations.push({
        stepId: step.stepId,
        title: step.title,
        driver: step.driver,
        action: step.action,
        ok,
        latencyMs,
        detail: detail.slice(0, 6_000),
      });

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
          detail: detail.slice(0, 500),
        })
      );

      task.currentIndex += 1;
      this.saveActiveTask(task);

      if (task.currentIndex < task.steps.length) {
        this.dispatchCurrentStep(ws, task, false);
        return;
      }

      await this.finishTaskWithSynthesis(ws, task);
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
      const startedAt = Date.now();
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

        const hasRiskyStep = plan.steps.some((s) => s.riskTier === 2);
        const task: ActiveTask = {
          taskId,
          command,
          initialMessage: plan.responseMessage,
          steps: plan.steps,
          currentIndex: 0,
          awaitingApprovalId: null,
          observations: [],
          startedAt,
        };

        // Backwards compatibility for v0.1 APK that does not yet report ACTION_RESULT
        if (!meta.supportsClosedLoop && !hasRiskyStep) {
          this.saveActiveTask(null);
          this.send(ws, makeEnvelope("STATE_UPDATE", { state: "IDLE", taskId }));
          this.send(
            ws,
            makeEnvelope("TASK_COMPLETE", {
              taskId,
              verified: true,
              summary: plan.responseMessage,
              totalMs: Date.now() - startedAt,
            })
          );
          return;
        }

        this.saveActiveTask(task);
        this.dispatchCurrentStep(ws, task, false);
      } catch (err) {
        if (abort.signal.aborted) return;
        this.saveActiveTask(null);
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

  private dispatchCurrentStep(ws: WebSocket, task: ActiveTask, approvedCurrent: boolean): void {
    const step = task.steps[task.currentIndex];
    if (!step) {
      void this.finishTaskWithSynthesis(ws, task);
      return;
    }

    if (step.riskTier === 2 && !approvedCurrent) {
      const approvalId = crypto.randomUUID();
      task.awaitingApprovalId = approvalId;
      this.saveActiveTask(task);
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
      makeEnvelope("STEP_UPDATE", {
        taskId: task.taskId,
        stepId: step.stepId,
        phase: "ACTION",
        title: step.title,
        driver: step.driver,
        riskTier: step.riskTier,
        latencyMs: 0,
        detail: `Running ${step.action}...`,
      })
    );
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

  private async finishTaskWithSynthesis(ws: WebSocket, task: ActiveTask): Promise<void> {
    this.saveActiveTask(null);
    const hasRealData = task.observations.some((o) => o.action !== "answer_only");
    let finalMessage = task.initialMessage;
    const allOk = task.observations.length === 0 || task.observations.every((o) => o.ok);

    if (hasRealData) {
      this.send(ws, makeEnvelope("STATE_UPDATE", { state: "VERIFYING", taskId: task.taskId }));
      try {
        const synth = await synthesizeWithFailover(
          task.command,
          task.initialMessage,
          task.observations,
          this.env
        );
        finalMessage = synth.message;
        this.send(
          ws,
          makeEnvelope("STEP_UPDATE", {
            taskId: task.taskId,
            stepId: "verify_summary",
            phase: "VERIFIED",
            title: "Verified outcome",
            driver: "verify",
            provider: synth.provider,
            model: synth.model,
            latencyMs: synth.latencyMs,
            detail: finalMessage,
          })
        );
      } catch {
        finalMessage = task.observations
          .map((o) => `${o.ok ? "Done" : "Failed"}: ${o.title} — ${o.detail}`)
          .join("\n");
      }
    }

    this.logAudit("TASK_COMPLETE", 0, `${allOk ? "OK" : "PARTIAL"}: ${task.command.slice(0, 120)}`);
    this.send(ws, makeEnvelope("STATE_UPDATE", { state: "IDLE", taskId: task.taskId }));
    this.send(
      ws,
      makeEnvelope("TASK_COMPLETE", {
        taskId: task.taskId,
        verified: allOk,
        summary: finalMessage,
        totalMs: Date.now() - task.startedAt,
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
        version: "0.2.0",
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
