import { z } from "zod";
import type { WallCatalog } from "../../../desk-api";
import { orderedProjects } from "./portfolio-progress";
import { wallProjectId } from "./wall-audience";
import { projectFields } from "./wall-catalog";
import { goalId, somaCatalogCommand, type WallSomaOptions } from "./wall-soma";

const unique = (id: z.ZodString) => z.array(id).max(1024).refine(ids => new Set(ids).size === ids.length);
const weight = z.number().positive();
const project = projectFields.extend({
  title: projectFields.shape.title.regex(/^[^\r\n]+$/),
  parent: wallProjectId.nullable(),
  contributesTo: unique(wallProjectId),
  addGoals: unique(goalId),
  excludeGoals: unique(goalId),
  effectiveGoals: unique(goalId),
  mode: z.enum(["activity", "equal", "weighted"]).optional(),
  directWeight: weight.optional(),
  weights: z.record(wallProjectId, weight).optional(),
});
const source = z.strictObject({
  version: z.literal(1),
  coverage: z.strictObject({ projects: z.literal("ready") }),
  projects: z.array(project).max(1024),
});

type Portfolio = NonNullable<WallCatalog["portfolio"]>;
type Project = z.infer<typeof project>;

function consistent(rows: Project[], records: WallCatalog["records"]) {
  const projects = new Map(rows.map(row => [row.id, row]));
  if (!orderedProjects(rows) || records.some(row => projects.has(row.id))) return false;
  const goals = new Set(records.filter(row => row.kind === "goal").map(row => row.id));
  return rows.every(row => {
    const targets = new Set(row.contributesTo);
    if (row.parent) targets.add(row.parent);
    if (Object.keys(row.weights ?? {}).some(key => !targets.has(key))) return false;
    const added = new Set(row.addGoals);
    const effective = new Set(row.parent ? projects.get(row.parent)?.effectiveGoals : []);
    for (const goal of added) {
      if (!goals.has(goal)) return false;
      effective.add(goal);
    }
    for (const goal of row.excludeGoals) {
      if (added.has(goal) || !goals.has(goal)) return false;
      effective.delete(goal);
    }
    return effective.size === row.effectiveGoals.length && row.effectiveGoals.every(goal => effective.has(goal));
  });
}

export async function readPortfolio(options: WallSomaOptions, catalog: Pick<WallCatalog, "records" | "coverage">): Promise<Portfolio> {
  const unavailable: Portfolio = { status: "unavailable", projects: [], work: null };
  if (catalog.coverage.goals !== "ready" || catalog.coverage.projects !== "ready") return unavailable;
  const parsed = source.safeParse(await somaCatalogCommand(options, "projects"));
  if (!parsed.success || !consistent(parsed.data.projects, catalog.records)) return unavailable;
  return { status: "ready", projects: parsed.data.projects, work: null };
}
