import { expect, test } from "bun:test";
import assert from "node:assert/strict";
import type { MyDayView } from "../../../../desk-api";
import { initDatabase } from "../../db/init";
import { composeDesk, type DeskOptions } from "../compose";
import { weekPlan } from "../week-plan";
import { localDay } from "../time";

type Task = MyDayView["outline"];
function task(id: string, fields: Partial<Task> = {}): Task {
  return { id, title: id, weight: 50, ordering: "parallel", children: [], estimateMinutes: 30, ...fields };
}

async function fixture() {
  const db = initDatabase(":memory:");
  const desk: DeskOptions = {
    enabled: true, displayName: "", rangerUrl: "", topN: 3, areas: [], sources: [],
    weekPreview: { start: "09:00", end: "10:00" },
    myDay: { cap: 5, dayOff: { workingDays: [1, 2, 3, 4, 5] } },
  };
  const at = (day: number, minute = 0) => new Date(2027, 2, 8 + day, 9, minute).getTime();
  const dateOf = (i: number) => localDay(at(i));
  const dates = Array.from({ length: 7 }, (_, i) => dateOf(i));
  const view = await composeDesk(db, desk, undefined, { now: at(0) });
  db.close();
  const plan = view.myDay;
  assert(plan?.priority);
  const draft = task("draft");
  const submit = task("submit", { dueDate: dateOf(0), estimateMinutes: 60 });
  const waiting = task("waiting");
  const area = task("area", { children: [
    task("chain", { ordering: "sequential", children: [submit, waiting] }),
    draft, task("renew", { dueDate: dateOf(5) }),
  ] });
  plan.outline.children = [area];
  plan.work.confirmedIds = [submit.id];
  plan.priority.items = [{ id: draft.id, reason: "balance" }];
  plan.priority.coverage = "complete";
  const coverage = view.calendarDays = dates.map((date, i) => ({
    date, coverage: i === 2 ? "partial" as const : "complete" as const, disabled: [],
    missingSources: i === 2 ? [{ source: "second", reason: "calendar.interval-uncovered" as const }] : [],
  }));
  const meeting = (index: number, minutes: number, offset = 0) => ({
    key: String(index), source: "a", calendar: "a", calendarId: "a", title: "Appointment",
    at: at(index, offset), end: at(index, minutes + offset), availability: { status: "busy" as const, provenance: "fixture" },
  });
  view.calendarAvailability = { sources: [], events: [meeting(1, 45), meeting(3, 15), meeting(4, 20)] };
  return { view, desk, plan, area, draft, submit, coverage, dateOf, meeting, at, read: () => weekPlan(view, desk) };
}

test("Week keeps deadlines, assignments and the plan untouched, withdrawing suggestions on lost coverage", async () => {
  const { view, dateOf, read, draft, coverage } = await fixture();
  const before = structuredClone(view.myDay);
  const preview = read();
  expect(preview.days.map(day => day.remainingMinutes)).toEqual([0, 15, null, 45, 40, 0, 0]);
  expect(preview.suggestions).toEqual([{ id: "draft", minutes: 30, date: dateOf(3), reasons: ["balance", "fits"] }]);
  expect(preview.held).toEqual([{ id: "waiting", reason: "blocked" }]);
  expect(preview.complete).toBe(false);
  expect(preview.days[2]?.missingSources[0]?.source).toBe("second");
  expect(view.myDay).toEqual(before);
  assert(coverage[3]);
  coverage[3].coverage = "partial";
  expect(read().suggestions[0]?.date).toBe(dateOf(4));
  delete draft.estimateMinutes;
  expect(read().held).toContainEqual({ id: draft.id, reason: "duration" });
});

test("Week requires a working day, a window, durations, and complete ranking evidence", async () => {
  const { desk, plan, read, submit } = await fixture();
  assert(plan.priority && desk.weekPreview);
  plan.priority.coverage = "partial";
  expect(read().suggestions).toEqual([]);
  expect(read().gaps).toContain("priority");
  plan.priority.coverage = "complete";
  delete submit.estimateMinutes;
  expect(read().days[0]?.remainingMinutes).toBeNull();
  delete desk.myDay;
  expect(read().days[1]?.dayOff).toBeNull();
  delete desk.weekPreview;
  expect(read().gaps).toContain("window");
  expect(read().suggestions).toEqual([]);
});

test("Week counts overlapping intervals once and refuses opaque commitments", async () => {
  const { view, meeting, read } = await fixture();
  assert(view.calendarAvailability);
  view.calendarAvailability.events.push(meeting(3, 15, 10), meeting(3, 15));
  expect(read().days[3]?.remainingMinutes).toBe(35);
  view.calendarAvailability.events.push({ ...meeting(3, 1), end: undefined });
  expect(read().days[3]?.remainingMinutes).toBeNull();
  expect(read().days[3]?.gaps).toContain("commitment");
});

test("Week uses priority order once per date and excludes delegated, completed, external and reserved tasks", async () => {
  const { plan, desk, area, read, dateOf } = await fixture();
  assert(plan.priority);
  area.children.push(
    task("later", { title: "draft" }), task("first", { title: "draft" }),
    task("closed", { done: true }), task("claimed"), task("pinned"),
    task("external", { external: { source: "fixture", syncedAt: dateOf(0) } }),
    task("paused", { deferredUntil: dateOf(3) }), task("repeating", { repeat: { unit: "day", interval: 1 } }),
    task("unranked"),
  );
  plan.work.selection = { kind: "manual", id: "pinned" };
  plan.handoffs = { claimed: { state: "working", line: "Delegated" } };
  plan.priority.items = ["pinned", "first", "claimed", "draft", "later"].map(id => ({ id, reason: "focus" }));
  desk.myDay = { cap: 5, dayOff: { workingDays: [1, 2, 3, 4, 5], overrides: { [dateOf(4)]: "off", [dateOf(6)]: "work" } } };
  const result = read();
  expect(result.suggestions.map(row => [row.id, row.date])).toEqual([["first", dateOf(3)], ["draft", dateOf(6)]]);
  expect(result.held).toEqual([
    { id: "later", reason: "unknown" },
    { id: "waiting", reason: "blocked" },
    { id: "paused", reason: "deferred" },
    { id: "repeating", reason: "recurring" },
    { id: "unranked", reason: "unranked" },
  ]);
});

test("Week ignores elapsed time, free meetings and duplicate reservations", async () => {
  const { plan, view, submit, read, at, meeting } = await fixture();
  assert(view.calendarAvailability && plan.priority);
  submit.estimateMinutes = 10;
  plan.work.confirmedIds.push(submit.id);
  view.generatedAt = at(0, 15);
  view.calendarAvailability.events.push({ ...meeting(0, 60), availability: { status: "free", provenance: "fixture" } });
  expect(read().days[0]?.remainingMinutes).toBe(35);
  plan.priority.revision += 1;
  expect(read().suggestions).toEqual([]);
});

test("Week does not invent future capacity for a meeting missing its end or a missing plan ID", async () => {
  const { view, plan, read, meeting } = await fixture();
  assert(view.calendarAvailability);
  view.calendarAvailability.events.push({ ...meeting(-1, 30), end: undefined });
  expect(read().suggestions).toEqual([]);
  expect(read().gaps).toContain("commitment");
  view.calendarAvailability.events = [];
  plan.work.confirmedIds.push("missing");
  expect(read().suggestions).toEqual([]);
  expect(read().gaps).toContain("plan");
});

test("Week leaves no room for a second suggestion and never promotes an oversized candidate", async () => {
  const { view, plan, area, read, dateOf } = await fixture();
  assert(plan.priority && view.calendarDays);
  for (const day of view.calendarDays) {
    day.coverage = "complete";
    day.missingSources = [];
  }
  area.children.push(task("large", { estimateMinutes: 90 }), task("last"), task("small", { estimateMinutes: 10 }));
  plan.priority.items = ["large", "draft", "small", "last"].map(id => ({ id, reason: "balance" }));
  const result = read();
  expect(result.complete).toBe(true);
  expect(result.held).toContainEqual({ id: "large", reason: "capacity" });
  expect(result.suggestions.map(row => [row.id, row.date])).toEqual([
    ["draft", dateOf(2)], ["small", dateOf(1)], ["last", dateOf(3)],
  ]);
});

test("Zurich skips ambiguous and missing local boundaries and counts elapsed minutes on DST days", async () => {
  const zone = process.env.TZ;
  try {
    process.env.TZ = "Europe/Zurich";
    const { desk, view, read } = await fixture();
    assert(view.calendarDays);
    desk.myDay = { cap: 5, dayOff: { workingDays: [0] } };
    for (const [date, elapsed] of [["2027-03-28", 120], ["2027-10-31", 240]] as const) {
      const sunday = view.calendarDays[6];
      assert(sunday);
      sunday.date = date;
      desk.weekPreview = { start: "02:30", end: "04:00" };
      expect(read().days[6]?.gaps).toContain("window");
      desk.weekPreview.start = "01:00";
      expect(read().days[6]?.remainingMinutes).toBe(elapsed);
    }
  } finally {
    if (zone === undefined) delete process.env.TZ;
    else process.env.TZ = zone;
  }
});

test("one Week minute gives the same conservative capacity across fractional meeting times", async () => {
  const { submit, draft, view, at, meeting, read } = await fixture();
  assert(view.calendarAvailability);
  submit.done = true;
  draft.estimateMinutes = 30;
  view.calendarAvailability.events.push({ ...meeting(0, 30, 30), at: at(0, 30) + 30000 });
  view.generatedAt = at(0) + 10000;
  const first = read();
  view.generatedAt = at(0) + 50000;
  expect(first).toEqual(read());
  expect(first.days[0]?.remainingMinutes).toBe(29);
  expect(first.suggestions[0]?.date).toBe(first.days[3]?.date);
});

test("Week needs priority from the current outline and day before suggesting an estimated task", async () => {
  const { plan, read, dateOf } = await fixture();
  const current = plan.priority;
  assert(current);
  for (const evidence of [undefined, { ...current, date: dateOf(-1) }, { ...current, revision: current.revision - 1 }]) {
    plan.priority = evidence;
    const preview = read();
    expect(preview.gaps).toContain("priority");
    expect(preview.suggestions).toEqual([]);
  }
  plan.priority = current;
  expect(read().suggestions).toHaveLength(1);
});
