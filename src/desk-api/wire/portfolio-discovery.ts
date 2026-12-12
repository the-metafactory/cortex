import type { PortfolioRelease } from "./portfolio-display";
import type { HealthPreference, PortfolioHealth } from "./portfolio-health";
interface DiscoveryRule {
  source: string;
  project: string;
  map?: number;
  label?: string;
  pathPrefix?: string;
}
interface DiscoveryOverride {
  source: string;
  work: string;
  project: string;
  mode: "include" | "exclude";
}
interface DiscoverySuggestion {
  id: string;
  kind: "project" | "assignment" | "stale";
  source: string;
  title: string;
  work?: string;
  project?: string;
}
export interface PortfolioWork {
  id: string;
  source: string;
  title: string;
  completed: boolean | null;
  projects: string[];
}
export interface PortfolioDiscovery {
  releases?: PortfolioRelease[];
  version: string;
  sources: { source: string; status: "ready" | "partial"; canContinue: boolean; observedAt: number }[];
  rules: DiscoveryRule[];
  overrides: DiscoveryOverride[];
  inbox: DiscoverySuggestion[];
  decisions: { suggestion: DiscoverySuggestion; decision: "accept" | "reject"; project?: string; requestId: string; at: number }[];
}
export interface PortfolioDiscoveryRequest {
  expectedVersion: string;
  approved: true;
  action:
    | ({ kind: "release" } & PortfolioRelease)
    | { kind: "health"; preference: HealthPreference }
    | { kind: "refresh"; repositories: string[]; desk: boolean; more?: boolean }
    | { kind: "rule"; rule: DiscoveryRule; enabled: boolean }
    | { kind: "override"; work: string; project: string; mode: "include" | "exclude" | "clear" }
    | { kind: "review"; id: string; decision: "accept" | "reject"; project?: string };
}
export interface PortfolioDiscoveryResponse {
  health?: PortfolioHealth;
  receipt: { requestId: string; at: number; replayed: boolean };
  discovery: PortfolioDiscovery;
  work: PortfolioWork[] | null;
}
