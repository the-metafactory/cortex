import { expect, test } from "bun:test";
import type { OutcomeRequest } from "../../../../desk-api";
import { initDatabase } from "../../db/init";
import { exercisePortfolioOutcomes, trial } from "../fixtures/portfolio-outcomes";
import { outcomeRequest, portfolioOutcomes } from "../portfolio-outcomes";

const context = {
  principal: "principal@example.invalid", goals: new Set(["G1", "G2"]),
  desk: { enabled: true, projectEdits: true, catalogHome: "/test/outcomes", displayName: "", topN: 5, rangerUrl: "", areas: [], sources: [] },
};
const review = { outcome: trial.id, result: "helped" as const, note: "One less pass", savedMinutes: 25, upkeepMinutes: null };
const add: OutcomeRequest["action"] = { kind: "add", outcomes: [trial] };

function fixture(db: ReturnType<typeof initDatabase>) {
  const read = (input?: Parameters<typeof portfolioOutcomes>[3]) => {
    const result = portfolioOutcomes(db, context, 123, input);
    if ("error" in result) throw new Error(result.error);
    return result;
  };
  const input = (action: OutcomeRequest["action"], expectedVersion = read().version) => ({
    requestId: crypto.randomUUID(), edit: { expectedVersion, approved: true as const, action },
  });
  return { read, input };
}

test("private outcome route enforces live Soma goals and keeps shared Wall catalog unchanged", exercisePortfolioOutcomes);

test("only provisional factual trials and server-timed bounded observations are accepted", () => {
  const valid = (action: unknown) => outcomeRequest.safeParse({ expectedVersion: "a".repeat(64), approved: true, action }).success;
  for (const change of [
    { id: "Title" }, { id: "bad--slug" }, { id: "a".repeat(65) }, { goal: "P1" }, { title: " " }, { title: "a".repeat(121) },
    { criterion: "" }, { criterion: "x".repeat(501) }, { trial: "x".repeat(501) }, { provisional: false }, { confirmed: true },
  ]) expect(valid({ kind: "add", outcomes: [{ ...trial, ...change }] })).toBe(false);
  expect(valid({ kind: "add", outcomes: [] })).toBe(false);
  for (const change of [
    { at: 5 }, { result: "success" }, { note: " " }, { note: "x".repeat(1001) }, { savedMinutes: -1 },
    { upkeepMinutes: 1441 }, { savedMinutes: 1.2 }, { upkeepMinutes: undefined },
  ]) expect(valid({ kind: "review", review: { ...review, ...change } })).toBe(false);
  expect(valid({ kind: "review", review: { ...review, savedMinutes: 1440, upkeepMinutes: 0 } })).toBe(true);
});

test("outcome and review writes roll back when receipt persistence fails", () => {
  using db = initDatabase(":memory:");
  const { input, read } = fixture(db);
  const before = read();
  expect(() => read(input({ kind: "add", outcomes: [trial, trial] }))).toThrow("invalid");
  expect(read()).toEqual(before);
  for (const action of [add, { kind: "review" as const, review }]) {
    const request = input(action);
    const prior = read();
    db.run("CREATE TRIGGER reject_trial BEFORE INSERT ON desk_portfolio_outcome_receipts BEGIN SELECT RAISE(ABORT, 'unwritten trial'); END");
    expect(() => read(request)).toThrow("unwritten trial");
    expect(read()).toEqual(prior);
    db.run("DROP TRIGGER reject_trial");
    expect(read(request).receipt?.replayed).toBe(false);
  }
  expect(() => read(input(add))).toThrow("conflict");
  expect(read().reviews).toEqual([{ ...review, at: 123 }]);
});

test("the 100-review window preserves old replay, exact minutes and scope boundaries", () => {
  using db = initDatabase(":memory:");
  const { input, read } = fixture(db);
  const approve = input({ kind: "add", outcomes: [trial, { ...trial, id: "second", goal: "G2" }] });
  read(approve);
  const first = input({ kind: "review", review: { ...review, outcome: "second" } });
  let current = read(first);
  for (let i = 0; i < 101; i++) {
    current = read(input({ kind: "review", review: { ...review, note: "  Pass " + String(i) + "  " } }, current.version));
  }
  expect(current.reviews).toHaveLength(100);
  expect(current.reviews[0]?.note).toBe("Pass 100");
  expect(current.reviews.at(-1)?.note).toBe("Pass 1");
  expect(read(first)).toEqual({ ...current, receipt: { requestId: first.requestId, replayed: true } });
  const onlySecond = portfolioOutcomes(db, { ...context, goals: new Set(["G2"]) }, 124);
  expect(onlySecond).toMatchObject({ outcomes: [{ id: "second" }], reviews: [{ outcome: "second", at: 123 }] });
  for (const other of [{ ...context, principal: "elsewhere@example.invalid" },
    { ...context, desk: { ...context.desk, catalogHome: "/test/other" } }]) {
    expect(portfolioOutcomes(db, other, 124)).toMatchObject({ outcomes: [], reviews: [] });
    expect(portfolioOutcomes(db, other, 124, approve)).toEqual({ error: "conflict" });
  }
});
