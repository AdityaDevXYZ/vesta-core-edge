export type OutgoingType =
  | "READY"
  | "STATE_UPDATE"
  | "STEP_UPDATE"
  | "ACTION_REQUEST"
  | "APPROVAL_REQUIRED"
  | "TASK_COMPLETE"
  | "ERROR";

export type IncomingType =
  | "AUTH"
  | "USER_COMMAND"
  | "INTERRUPT"
  | "UI_TREE_DIFF"
  | "ACTION_RESULT"
  | "APPROVAL_DECISION"
  | "KILL_SWITCH";

export type AgentState =
  | "IDLE"
  | "LISTENING"
  | "PLANNING"
  | "ACTING"
  | "VERIFYING"
  | "AWAITING_APPROVAL"
  | "STOPPED"
  | "ERROR";

export type Tier = "T0" | "T1" | "T2";
export type RiskTier = 0 | 1 | 2;

export interface VestaEnvelope<T = Record<string, unknown>> {
  type: OutgoingType | IncomingType;
  id: string;
  timestamp: number;
  payload: T;
}

export interface PlannedStep {
  stepId: string;
  title: string;
  driver: "intent" | "accessibility" | "shizuku" | "web" | "github" | "storage" | "vision" | "verify";
  action: string;
  params: Record<string, unknown>;
  riskTier: RiskTier;
  verifyHint: string;
}

export interface PlanResult {
  objectiveSummary: string;
  steps: PlannedStep[];
  responseMessage: string;
  tier: Tier;
  provider: string;
  model: string;
  latencyMs: number;
}

export function makeEnvelope<T extends Record<string, unknown>>(
  type: OutgoingType,
  payload: T,
  id: string = crypto.randomUUID()
): VestaEnvelope<T> {
  return {
    type,
    id,
    timestamp: Date.now(),
    payload,
  };
}
