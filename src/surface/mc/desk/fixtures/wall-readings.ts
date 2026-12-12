import { projectWallCatalog } from "../wall-catalog";
import { catalogFixture } from "./wall-catalog";
import { wallDisplay } from "./wall-audience";

export const clock = Date.parse("2024-03-03T10:00:00Z");
export const at = (hours: number) => new Date(clock - hours * 3600000).toISOString();
export const metric = {
  type: "metric", measurement: "latency", direction: "lower", baselineAt: at(169),
  sensor: { name: "service", freshHours: 1, overrideHours: 2 },
};
export const sample = (hours: number, value: number, unit = "min") => ({
  type: "sample", measurement: metric.measurement, at: at(hours), value, unit,
});
export const rule = {
  type: "rule", measurement: metric.measurement, confirmed: true,
  rule: { id: "rule1", unit: "min", threshold: 10, tolerance: 1, graceHours: 1, signal: "at-risk" },
};

export async function readingFixture() {
  const fixture = await catalogFixture();
  fixture.response.records.push({ id: "G1", title: "Response", kind: "goal", lifecycle: "active", source: "soma" });
  await fixture.answer();
  let view = await fixture.view();
  const edit = async (change: unknown) => {
    view = await fixture.view({ expectedVersion: view.version, change });
  };
  const observe = async (input: unknown, id = "G1") => edit({ op: "observe", id, input });
  const snapshot = (period = "baseline", now = clock, audience = "personal") => {
    const display = wallDisplay(audience);
    const lease = { ...display.lease, issuedAt: now, expiresAt: now + 10000 };
    const result = projectWallCatalog({ ...display, lease }, view, now, period);
    if (!result) throw new Error("Projection denied");
    return result;
  };
  const fresh = () => {
    const row = snapshot().measurements[0];
    if (!row || !("state" in row) || row.state !== "fresh") throw new Error("Expected fresh reading");
    return row;
  };
  return { ...fixture, edit, observe, snapshot, fresh, current: () => view };
}
