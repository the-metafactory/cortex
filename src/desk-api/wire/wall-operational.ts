import type { LiveWorkSnapshot } from "./live-work";
import type { PlacementSnapshot } from "./placement";

type Coverage = "ready" | "partial" | "unavailable" | "withheld";

interface Attention {
  id: string;
  kind: "decision" | "grilling" | "escalation" | "agent-failed" | "agent-blocked" | "mail-handoff" | "task-handoff" | "thread" | "run";
  title: string;
  review?: string;
}

interface Todo {
  id: string;
  title: string;
  dueDate?: string;
  context: string[];
  review?: string;
}

export interface WallOperational {
  coverage: Record<"desk" | "calendar" | "myDay" | "studio" | "live" | "placement", Coverage>;
  needsYou: Attention[];
  now: (Todo & { selection: "manual" | "suggested" | "unverified" }) | null;
  comingUp: (
    | { id: string; kind: "meeting"; title: string; start: number; end: number; review?: string }
    | (Todo & { kind: "todo" })
  )[];
  liveWork: LiveWorkSnapshot | null;
  placement: PlacementSnapshot | null;
}
