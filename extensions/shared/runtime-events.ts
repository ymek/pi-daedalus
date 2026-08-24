export const DEVELOPER_STATE_CHANGED_EVENT =
  "pi-developer:state-changed" as const;

export type DeveloperStateChangedEvent = {
  source: "goal" | "conductor" | "controller" | "queue";
  reason: string;
  sessionId?: string;
  workspace?: string;
};
