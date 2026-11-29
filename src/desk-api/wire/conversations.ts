export type Policy = "local" | "cloud";

export type OwnerType =
  | "graph-node" | "graph-map" | "graph-ruling" | "graph-close"
  | "balance-task" | "balance-project" | "balance-inbox-task"
  | "studio-thread" | "studio-capture" | "studio-note" | "studio-response" | "studio-close"
  | "flow" | "routine" | "calendar-event" | "reminder" | "soma-goal" | "tana-note" | "desk-note" | "mail-draft"
  | "work-brief" | "work-start" | "work-cancel";

export interface ObjectRef {
  owner: OwnerType;
  id: string;
  url?: string;
}

export type OriginKind = "studio" | "balance" | "graph" | "discord-dm" | "discord-thread" | "web" | "imported-studio-session";

export interface Origin {
  kind: OriginKind;
  ref?: string;
}

export type ConversationState = "current" | "archived";

export interface ConversationMeta {
  id: string;
  stack: string;
  title: string;
  links: ObjectRef[];
  policy: Policy;
  state: ConversationState;
  pinned: boolean;
  activity: { lastAt: string; status: "working" | "waiting" | "idle" };
  origin: Origin;
  discord?: { threadId: string; usedAt: string };
}

export interface SubmissionView {
  inputId: string;
  submission: string;
  status: "queued" | "placed" | "done" | "unanswered";
  reason?: string;
  answer?: string;
}

/** glossary-ignore: data */
export interface ConversationEntry {
  id: string;
  kind: string;
  role?: "user" | "assistant" | "tool" | "system";
  text?: string;
  data?: unknown;
  at?: number;
  error?: string;
  model?: string;
}

export interface ConversationResponseUpdate {
  cursor: number | null;
  generation: string | null;
  working: boolean;
  text?: string | null;
  append?: string;
  entries?: ConversationEntry[];
}

export type OperationState = "proposed" | "confirmed" | "running" | "created" | "failed" | "uncertain";

export interface OperationAuthorityConfirmation {
  kind: "confirmation";
  transport: "web" | "discord";
}

export interface OperationAuthorityGrant {
  kind: "grant";
  grantId: string;
  scope: "conversation" | "global";
}

export type OperationAuthority = OperationAuthorityConfirmation | OperationAuthorityGrant;

export interface OperationHistoryEntry {
  state: OperationState;
  at: string;
  detail?: string;
}

export interface OperationRecord {
  operationId: string;
  conversationId: string;
  proposalId: string;
  revision: number;
  owner: OwnerType;
  state: OperationState;
  canonicalId?: string;
  url?: string;
  digest?: string;
  authority?: OperationAuthority;
  history: OperationHistoryEntry[];
}

export interface CloudChoice {
  id: string;
  provider: string;
  model: string;
}

export interface ModelChoices {
  cloud: CloudChoice[];
  chosen: string | null;
  using: string | null;
}

export type SourceState =
  | { state: "available"; policy: Policy; title: string; context?: string; url?: string }
  | { state: "unavailable"; reason: "gone" | "unauthorized" | "unreadable" };

export type SourceView = { ref: ObjectRef } & SourceState;

export interface ExchangeLine {
  who: "principal" | "assistant";
  text: string;
}

export interface LinkedView {
  owner: OwnerType;
  title: string | null;
}

export interface OverviewRow {
  conversation: ConversationMeta;
  linked: LinkedView[];
  latest: ExchangeLine | null;
  match: ExchangeLine | null;
}

export interface OverviewPage {
  rows: OverviewRow[];
  next?: string;
}

export interface ConversationDiscord {
  available: boolean;
  url?: string;
  blocked?: string;
  reason?: string;
}

export interface ConversationStudio {
  scope: "thread" | "note";
  subject: string;
  outcome: OperationRecord | null;
}

export interface ConversationDetail {
  conversation: ConversationMeta;
  models: ModelChoices;
  sources: SourceView[];
  draft: string;
  pending: SubmissionView[];
  studio: ConversationStudio | null;
  discord?: ConversationDiscord;
}

export interface Organize {
  pinned?: boolean;
  state?: ConversationState;
  cloud?: string | null;
}
