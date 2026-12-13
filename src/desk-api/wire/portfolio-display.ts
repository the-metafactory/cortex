import type { WallAudience } from "./wall";

export interface PortfolioRelease {
  project: string;
  audience: WallAudience;
  fields: ("title" | "progress" | "health" | "trend" | "attention")[];
  work: string[];
}

export interface WallPortfolio {
  version: 1;
  projects: {
    id: string;
    title: string;
    parent: string | null;
    contributesTo: string[];
    progress?: { completed: number; total: number; unknown: number; progress: number | null };
    health?: {
      status: "on-track" | "at-risk" | "off-track" | "unknown";
      reasons: ("progress" | "activity" | "blockers" | "milestone")[];
    };
    trends?: { days: 1 | 7 | 30; delta: number | null }[];
    attentionMinutes?: number | null;
  }[];
}
