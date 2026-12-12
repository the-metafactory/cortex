import type { LiveWorkSnapshot } from "./live-work";
import type { PlacementSnapshot } from "./placement";

type WallOperationalCoverage = "ready" | "partial" | "unavailable" | "withheld";

interface WallAttention {
  id: string;
  kind: "decision" | "grilling" | "escalation" | "agent-failed" | "agent-blocked" | "mail-handoff" | "task-handoff" | "thread" | "run";
  title: string;
  review?: string;
}

interface WallTodo {
  id: string;
  title: string;
  dueDate?: string;
  context: string[];
  review?: string;
}

export interface WallOperational {
  coverage: Record<"desk" | "calendar" | "myDay" | "studio" | "live" | "placement", WallOperationalCoverage>;
  needsYou: WallAttention[];
  now: (WallTodo & { selection: "manual" | "suggested" | "unverified" }) | null;
  comingUp: (
    | { id: string; kind: "meeting"; title: string; start: number; end: number; review?: string }
    | (WallTodo & { kind: "todo" })
  )[];
  liveWork: LiveWorkSnapshot | null;
  placement: PlacementSnapshot | null;
}
