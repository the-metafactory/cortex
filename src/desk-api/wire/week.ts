import type { CalendarDayCoverage } from "./calendar";

export type WeekGap = "coverage" | "workday" | "window" | "commitment" | "duration" | "priority" | "plan";
export type WeekHold = "blocked" | "deferred" | "recurring" | "duration" | "unranked" | "capacity" | "unknown";
export interface WeekPreview {
  revision: string;
  outlineRevision: number;
  timeZone: string;
  startDate: string;
  endDate: string;
  days: (CalendarDayCoverage & {
    dayOff: boolean | null;
    remainingMinutes: number | null;
    gaps: WeekGap[];
  })[];
  suggestions: {
    id: string;
    date: string;
    minutes: number;
    reasons: ("manual" | "due" | "balance" | "focus" | "fits")[];
  }[];
  held: { id: string; reason: WeekHold }[];
  complete: boolean;
  gaps: WeekGap[];
}
