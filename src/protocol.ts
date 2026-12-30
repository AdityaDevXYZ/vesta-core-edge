export type OutgoingType =  
  | "READY"  
  | "STATE_UPDATE"  
  | "STEP_UPDATE"  
  | "ACTION_REQUEST"  
  | "APPROVAL_REQUIRED"  
  | "TASK_COMPLETE"  
  | "CHAT_REPLY"  
  | "QUEUE_UPDATE"  
  | "MEMORY_SNAPSHOT"  
  | "LIVE_TOKEN"  
  | "PONG"  
  | "ERROR";  

export type IncomingType =  
  | "AUTH"  
  | "USER_COMMAND"  
  | "INTERRUPT"  
  | "UI_TREE_DIFF"  
  | "ACTION_RESULT"  
  | "APPROVAL_DECISION"  
  | "USER_TAKEOVER"  
  | "REQUEST_LIVE_TOKEN"  
  | "LIST_MEMORY"  
  | "UPSERT_MEMORY"  
  | "DELETE_MEMORY"  
  | "UPSERT_PLAYBOOK"  
  | "DELETE_PLAYBOOK"  
  | "PING"  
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
  driver:  
    | "intent"  
    | "system"  
    | "accessibility"  
    | "notifications"  
    | "storage"  
    | "contacts"  
    | "calendar"  
    | "browser"  
    | "web"  
    | "github"  
    | "shizuku"  
    | "vision"  
    | "verify";  
  action: string;  
  params: Record<string, unknown>;  
  riskTier: RiskTier;  
  verifyHint: string;  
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
