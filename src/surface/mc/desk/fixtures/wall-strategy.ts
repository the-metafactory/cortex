import { wallDisplay } from "./wall-audience";
import { assignmentChange, projectChange, publishChange } from "./wall-catalog";
import { at, clock, metric, readingFixture, rule, sample } from "./wall-readings";
import { projectWallStrategy } from "../wall-strategy";
import type { WallWorkFact } from "../wall-work";

const publishedTo: WallWorkFact["publishedTo"] = ["office", "personal"];
const project = { id: "P1", publishedTo };
const wait: WallWorkFact["wait"] = { publishedTo: ["personal"], principal: true, attentionKey: "review:1" };
export const task: WallWorkFact = { kind: "task", id: "a", title: "Service", publishedTo };
export const activity: WallWorkFact[] = [
  { ...task, active: true, projects: [project, project], due: at(1), blocked: true, wait },
  { ...task, kind: "run", active: true, projects: [project], wait, neglected: true },
  { ...task, id: "b", kind: "meeting", start: "2024-03-03T23:30:00Z", end: "2024-03-04T00:15:00Z" },
  { ...task, id: "c", due: "2024-04-01T21:59:59Z" },
  { ...task, id: "d", due: "2024-04-01T22:00:00Z" },
];

export async function strategyFixture() {
  const rig = await readingFixture();
  try {
    rig.response.records.push({ id: "G2", title: "Trust", kind: "goal", lifecycle: "active", source: "soma" });
    for (const from of ["G1", "G2"]) rig.response.links.push({ from, to: "M1" });
    await rig.answer();
    let catalog = await rig.view();
    for (const change of [
      projectChange("P1"), projectChange("P2"), publishChange("G1"), publishChange("G2"), publishChange("M1"),
      assignmentChange("G1", "M1"), assignmentChange("G2", "M1"),
      assignmentChange("P1", "G2", false), assignmentChange("P1", "G1"),
      ...[metric, rule, sample(169, 10), sample(1, 12), { type: "assessment", status: "on-track", at: at(1) },
        { type: "schedule", once: "2024-03-02" }, { ...metric, measurement: "audit" },
        { ...metric, measurement: "survey" }, { ...sample(4, 15), measurement: "survey" },
      ].map(input => ({ op: "observe", id: "G1", input })),
      { op: "publish-metric", id: "latency", goal: "G1", share: ["office"] },
    ]) catalog = await rig.view({ expectedVersion: catalog.version, change });

    const read = (selection: unknown = {}, target = "personal", work: unknown = activity, zone = "Europe/Zurich", now = clock) => {
      const display = wallDisplay(target);
      const lease = { ...display.lease, issuedAt: now, expiresAt: now + 10000 };
      const result = projectWallStrategy({ authority: { ...display, lease }, catalog, work, now, timeZone: zone, selection });
      if (!result) throw new Error("Invalid strategy request");
      return result;
    };
    return { read, catalog, close: () => rig.close() };
  } catch (error) {
    await rig.close();
    throw error;
  }
}
