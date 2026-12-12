import { expect, test } from "bun:test";
import { unregistered, wallDisplay, wallFacts, wallNow } from "../fixtures/wall-audience";
import { projectWall } from "../wall-audience";

const personal = wallDisplay("personal");
const office = wallDisplay("office");
const facts = wallFacts(true);
const project = (authority: unknown, data: unknown = facts) => projectWall(authority, data, wallNow);

test("only explicit anonymous access can see public material without a lease", () => {
  expect(project(unregistered)).toEqual({
    audience: "public",
    records: [
      { id: "g1", kind: "goal", title: "Reduce response time" },
      { id: "m1", kind: "mission", title: "Improve service" },
    ],
    measurements: [],
    links: [{ from: "g1", to: "m1" }],
  });
  expect(project(wallDisplay("public"))).toEqual(project(unregistered));
  for (const authority of [null, undefined, {}, { ...unregistered, audience: "personal" }, { ...unregistered, revoked: true }]) {
    expect(project(authority)).toBeNull();
  }
});

test("deny invalid registration, selection, ceiling and mismatched, revoked or inactive leases", () => {
  for (const patch of [
    { kind: "unknown" }, { displayId: "" }, { revoked: true }, { revoked: 0 },
    { ceiling: "office" }, { ceiling: "unknown" }, { audience: "unknown" },
    { lease: null }, { lease: office.lease },
  ]) expect(project({ ...personal, ...patch })).toBeNull();
  for (const patch of [
    { displayId: "other" }, { issuedAt: wallNow + 1 }, { expiresAt: wallNow },
    { expiresAt: Infinity }, { expiresAt: String(wallNow + 1) }, { revoked: true }, { revoked: undefined },
  ]) expect(project({ ...personal, lease: { ...personal.lease, ...patch } })).toBeNull();
  expect(projectWall(personal, facts, NaN)).toBeNull();
  expect(projectWall(personal, facts, personal.lease.expiresAt)).toBeNull();
});

test("private membership and values cannot influence public or office bytes", () => {
  for (const authority of [unregistered, office]) {
    expect(JSON.stringify(project(authority))).toBe(JSON.stringify(project(authority, wallFacts(false))));
  }
});

test("downgrading clears readings and then membership without changing prior output", () => {
  const detail = project(personal);
  expect(project(office)?.measurements).toEqual([{ id: "r1", goal: "g1", masked: true }]);
  expect(project(unregistered)?.measurements).toEqual([]);
  expect(detail?.measurements[0]).toEqual({
    id: "r1", goal: "g1", value: 12, unit: "min", at: "2026-12-12T09:00:00Z",
  });
  expect(detail?.records).toHaveLength(3);
  expect(detail?.links).toHaveLength(2);
});

test("release each edge and reading separately, including between visible records", () => {
  const publishedTo = ["personal"];
  const hidden = {
    ...facts, links: facts.links.map(link => ({ ...link, publishedTo })),
    measurements: facts.measurements.map(m => ({ ...m, publishedTo, reading: { ...m.reading, publishedTo: ["public"] } })),
  };
  expect(project(unregistered, hidden)?.links).toEqual([]);
  expect(project(unregistered, hidden)?.measurements).toEqual([]);
  expect(project(personal, hidden)?.measurements[0]).toEqual({ id: "r1", goal: "g1", masked: true });
});

test("unknown fields including Day, graph metadata, totals and trends stay out", () => {
  const extra = { day: { transcript: "private" }, primary: true, totals: 55, trend: "worsening", baseline: 10, delta: 2 };
  const extended = {
    ...extra,
    records: facts.records.map(row => ({ ...row, ...extra })),
    measurements: facts.measurements.map(row => ({ ...row, ...extra })),
    links: facts.links.map(row => ({ ...row, ...extra })),
  };
  for (const authority of [unregistered, office, personal]) expect(project(authority, extended)).toEqual(project(authority));
});

test("malformed publications, unsafe fields, dangling links and non-goal readings fail closed", () => {
  const [goal, mission] = facts.records;
  const [measurement] = facts.measurements;
  for (const patch of [
    { publishedTo: "public" }, { publishedTo: ["public", "unknown"] }, { publishedTo: undefined },
    { id: "invalid/path" }, { title: { nested: true } }, { kind: "day" },
  ]) {
    expect(project(unregistered, { ...facts, records: [{ ...goal, ...patch }] })?.records).toEqual([]);
  }
  const invalid = { ...facts, records: [mission], measurements: [{ ...measurement, goal: "m1" }] };
  expect(project(personal, invalid)?.links).toEqual([]);
  expect(project(personal, invalid)?.measurements).toEqual([]);
  expect(project(personal, { day: facts })).toBeNull();
});

test("omitted, unreleased and malformed readings yield the same fixed mask", () => {
  const [measurement] = facts.measurements;
  const masked = [{ id: "r1", goal: "g1", masked: true as const }];
  const measurements = [{ id: "r1", goal: "g1", publishedTo: ["personal"] }];
  expect(project(personal, { ...facts, measurements })?.measurements).toEqual(masked);
  for (const patch of [{ value: { nested: 1 } }, { value: Infinity }, { at: "invalid" }, { publishedTo: undefined }]) {
    const reading = { ...measurement?.reading, ...patch };
    const rows = [{ ...measurement, reading }];
    expect(project(personal, { ...facts, measurements: rows })?.measurements).toEqual(masked);
  }
});

test("leases last at most two 15-second reconciliation intervals from issuance", () => {
  const lease = { ...personal.lease, expiresAt: wallNow + 30_000 };
  const display = { ...personal, lease };
  expect(projectWall(display, facts, lease.expiresAt - 1)?.audience).toBe("personal");
  expect(projectWall(display, facts, lease.expiresAt)).toBeNull();
  expect(projectWall(display, facts, lease.issuedAt - 1)).toBeNull();
  expect(project({ ...display, lease: { ...lease, expiresAt: lease.expiresAt + 1 } })).toBeNull();
  expect(project({ ...display, lease: { ...lease, issuedAt: wallNow - 1 } })).toBeNull();
});

test("reject duplicate IDs across withheld and visible records before resolving any reference", () => {
  const alias = { ...facts.records[0], id: "g2" };
  const duplicate = { ...facts.measurements[1], publishedTo: ["personal"] };
  for (const authority of [unregistered, office, personal]) {
    expect(project(authority, { ...facts, records: [alias, ...facts.records] })).toBeNull();
    expect(project(authority, { ...facts, measurements: [...facts.measurements, duplicate] })).toBeNull();
  }
});

test("inherited registration, lease and anonymous grants have no authority", () => {
  expect(project(Object.create(personal))).toBeNull();
  expect(project(Object.create(unregistered))).toBeNull();
  expect(project({ ...personal, lease: Object.create(personal.lease) })).toBeNull();
  const { ceiling, ...own } = personal;
  expect(project(Object.assign(Object.create({ ceiling }), own))).toBeNull();
});

test("inherited publications and data fields cannot release records, links or readings", () => {
  const { publishedTo, ...goal } = facts.records[0]!;
  const inherited = Object.assign(Object.create({ publishedTo }), goal);
  expect(project(unregistered, { ...facts, records: [inherited] })?.records).toEqual([]);
  const links = facts.links.map(link => Object.create(link));
  expect(project(personal, { ...facts, links })?.links).toEqual([]);
  const measurements = facts.measurements.map(row => Object.create(row));
  expect(project(personal, { ...facts, measurements })?.measurements).toEqual([]);
  const row = facts.measurements[0]!;
  const { value, ...detail } = row.reading;
  const reading = Object.assign(Object.create({ value }), detail);
  const result = project(personal, { ...facts, measurements: [{ ...row, reading }] });
  expect(result?.measurements).toEqual([{ id: "r1", goal: "g1", masked: true }]);
});

test("sparse arrays cannot inherit a publication grant or a released row", () => {
  const publishedTo = new Array<string>(1);
  Object.setPrototypeOf(publishedTo, ["public"]);
  const record = { ...facts.records[0], publishedTo };
  expect(project(unregistered, { ...facts, records: [record] })?.records).toEqual([]);
  const records = new Array<unknown>(1);
  Object.setPrototypeOf(records, facts.records);
  expect(project(unregistered, { ...facts, records })).toBeNull();
});
