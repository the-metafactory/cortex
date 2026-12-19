import { EVIDENCE_AVAILABILITIES } from "../../desk-sdk/evidence-availability";
export { EVIDENCE_AVAILABILITIES };

export type EvidenceAvailability = (typeof EVIDENCE_AVAILABILITIES)[number];

export const ASK_REFUSAL_REASONS = ["evidence-revoked", "evidence-missing", "local-unavailable", "evidence-unverified"] as const;

export type AskRefusalReason = (typeof ASK_REFUSAL_REASONS)[number];

/** The canonical conversation source of one Desk card. A client attaches it to a question as it is. */
export interface DeskCardSource {
  kind: "desk-card";
  key: string;
  title: string;
}

/** One piece of evidence behind a card's deadline. `id` is stable across reads; `availability` is as of the read that served the card. */
export interface DeadlineEvidenceLink {
  id: string;
  kind: "mail" | "event" | "note";
  title: string;
  availability: EvidenceAvailability;
  url?: string;
  eventKey?: string;
}

/** What a client sends with a question: the card and the ids of the deadline evidence it attached. */
export interface AskCardReference {
  card: DeskCardSource;
  evidence: string[];
}

/** What the response returns so a client can open each cited evidence and return to the card. */
export interface AskReferenceView {
  card: DeskCardSource;
  evidence: DeadlineEvidenceLink[];
}

/** The body of a refused ask. Nothing reached a model, no conversation was started, and no cloud fallback was tried. */
export interface AskRefusal {
  ok: false;
  error: string;
  refusal: { reason: AskRefusalReason; card?: DeskCardSource; evidence: string[] };
}
