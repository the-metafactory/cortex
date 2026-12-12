import { z } from "zod";
import type { projectWallCatalog } from "./wall-catalog";
import type { Work } from "./wall-work";

export type CatalogProjection = NonNullable<ReturnType<typeof projectWallCatalog>>;
export const severity = z.enum(["critical", "warning", "attention", "informational"]);
const levels = {
  "missed-deadline": "critical", "off-track": "critical",
  blocked: "warning", "overdue-review": "warning", "worsening-trend": "warning", "at-risk": "warning",
  neglected: "attention", stale: "attention", unavailable: "attention", "never-measured": "attention",
  "assessment-disagreement": "attention", "unlinked-project": "informational",
} as const satisfies Record<string, z.infer<typeof severity>>;

interface Subject {
  record?: string;
  measurement?: string;
  ruleId?: string;
  work?: Pick<Work, "id" | "kind">;
  source?: keyof CatalogProjection["coverage"];
}
type Exception = Subject & { severity: z.infer<typeof severity>; reason: keyof typeof levels };

type Scope = Pick<CatalogProjection, "records" | "links" | "coverage"> & {
  measurements: CatalogProjection["measurements"][number][];
};

export function wallExceptions(catalog: Scope, work: Work[], now: number, filter?: Exception["severity"]) {
  const rows: Exception[] = [];
  const add = (reason: Exception["reason"], subject: Subject) => {
    const severity = levels[reason];
    if (!filter || severity === filter) rows.push({ severity, reason, ...subject });
  };
  for (const source of Object.keys(catalog.coverage) as (keyof CatalogProjection["coverage"])[]) {
    if (catalog.coverage[source] === "unavailable") add("unavailable", { source });
  }
  const linked = new Set(catalog.links.map(edge => edge.from));
  for (const { id: record, kind, overdue, assessment } of catalog.records) {
    if (overdue) add("overdue-review", { record });
    if (assessment === "at-risk" || assessment === "off-track") add(assessment, { record });
    if (kind === "project" && !linked.has(record)) add("unlinked-project", { record });
  }
  for (const reading of catalog.measurements) {
    if ("masked" in reading) continue;
    const subject = { record: reading.goal, measurement: reading.id };
    if (reading.state !== "fresh") {
      add(reading.state, subject);
      if (reading.state === "never-measured" && reading.available === false) add("unavailable", subject);
      continue;
    }
    if (reading.trend === "worsening") add("worsening-trend", subject);
    if (reading.signal) add(reading.signal, { ...subject, ruleId: reading.ruleId });
    if (reading.discrepancy) add("assessment-disagreement", { ...subject, ruleId: reading.ruleId });
  }
  for (const { id, kind, due, blocked, neglected } of work) {
    const subject = { work: { id, kind } };
    if (due && Date.parse(due) < now) add("missed-deadline", subject);
    if (blocked) add("blocked", subject);
    if (neglected) add("neglected", subject);
  }
  return rows.sort((a, b) => severity.options.indexOf(a.severity) - severity.options.indexOf(b.severity));
}
