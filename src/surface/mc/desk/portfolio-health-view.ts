import type { PortfolioHealth, WallCatalog } from "../../../desk-api";
import { discoveryHash, reconcileDiscovery, type DiscoveryState } from "./portfolio-discovery";
import { healthSnapshot, healthView, recordHealth } from "./portfolio-health";
import { privateProgress } from "./portfolio-progress";
import { metricEvents, wallHistory } from "./wall-observations";
import { activeMeasurementRule, strategicReadings } from "./wall-readings";

type Projects = NonNullable<WallCatalog["portfolio"]>["projects"];
interface HealthContext {
  releases?: boolean;
  days: number;
  projects: Projects;
  catalog: WallCatalog;
}

export function healthContext(request: Request, projects: Projects, catalog: WallCatalog): HealthContext | undefined {
  const value = request.headers.get("X-Desk-Health");
  if (value !== "1" && value !== "7" && value !== "30") return;
  return { days: Number(value), projects, catalog, releases: request.headers.get("X-Desk-Releases") === "1" };
}

function goalEvidence(catalog: WallCatalog, at: number) {
  const history = wallHistory.parse(catalog.history);
  const readings = strategicReadings(catalog.records, history, at, "baseline");
  const events = Map.groupBy(metricEvents(history.map(row => row.input)), row => row.measurement);
  const byGoal = Map.groupBy(readings.measurements, row => row.goal);
  return (goals: string[]) => {
    if (!goals.length || catalog.coverage.goals !== "ready") return null;
    let healthy = 0;
    for (const id of goals) {
      const metrics = byGoal.get(id);
      if (!metrics?.length || metrics.some(row => row.state !== "fresh"
        || activeMeasurementRule(events.get(row.id) ?? [], row.direction)?.unit !== row.unit)) return null;
      if (!metrics.some(row => row.state === "fresh" && row.signal)) healthy++;
    }
    return healthy / goals.length;
  };
}

type Event = Pick<PortfolioHealth["events"][number], "kind" | "requestId">;

export function portfolioHealth(
  context: HealthContext, state: DiscoveryState, at: number,
  discovery = reconcileDiscovery(state, context.projects), event?: Event,
): PortfolioHealth {
  const { projects, catalog, days } = context;
  const log = state.health ?? { preferences: [], frames: [] };
  const preferences = new Map(log.preferences.map(row => [row.project, row]));
  const scope = discoveryHash([
    state.sources.map(row => [row.source, row.stamp]),
    catalog.records.filter(row => row.share.length).map(row => [row.id, row.share]),
    catalog.memberships, catalog.publications,
  ]);
  const work = discovery.work;
  const complete = work && discovery.sources.every(row => row.status === "ready" && !row.canContinue);
  const rollups = complete ? privateProgress(projects, catalog.records, catalog.links, work) : null;
  const progress = new Map(rollups?.map(row => [row.id, row.progress]));
  const assignments = new Map<string, string[]>();
  for (const item of work ?? []) {
    for (const project of item.projects) {
      const ids = assignments.get(project) ?? [];
      ids.push(item.id);
      assignments.set(project, ids);
    }
  }
  const share = goalEvidence(catalog, at);
  const current = healthSnapshot(scope, at, projects.map(row => ({
    id: row.id, lifecycle: row.lifecycle, progress: progress.get(row.id) ?? null,
    preference: preferences.get(row.id) ?? null, goalShare: share(row.effectiveGoals),
    membership: discoveryHash([row.parent, row.contributesTo, row.effectiveGoals, assignments.get(row.id)]),
  })));
  if (event) {
    recordHealth(log, current, event);
    state.health = log;
  }
  return { ...healthView(log, current, days), rollups };
}
