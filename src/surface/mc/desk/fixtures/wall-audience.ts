export const wallNow = Date.parse("2026-12-12T10:00:00Z");

export function wallDisplay(audience: string) {
  return {
    kind: "registered", displayId: "display1", revoked: false, ceiling: "personal", audience,
    lease: { displayId: "display1", audience, issuedAt: wallNow, expiresAt: wallNow + 15000, revoked: false },
  };
}

export const unregistered = { kind: "unregistered" };

export function wallFacts(withPrivate: boolean) {
  const publishedTo = ["public", "office", "personal"];
  const restricted = ["personal"];
  const goal = { id: "g1", kind: "goal", title: "Reduce response time", publishedTo };
  const mission = { id: "m1", kind: "mission", title: "Improve service", publishedTo };
  const privateGoal = { ...goal, id: "g2", title: "Build trust", publishedTo: restricted };
  const reading = {
    id: "r1", goal: goal.id, publishedTo: ["office", "personal"],
    reading: {
      publishedTo: restricted, value: withPrivate ? 12 : 18, unit: "min",
      at: "2026-12-12T09:00:00Z", command: "withheld",
    },
  };
  const link = { from: goal.id, to: mission.id, publishedTo };
  return {
    records: [goal, mission, ...(withPrivate ? [privateGoal] : [])],
    links: [link, ...(withPrivate ? [{ ...link, from: privateGoal.id }] : [])],
    measurements: [reading, ...(withPrivate ? [{ ...reading, goal: privateGoal.id, id: "r2", publishedTo }] : [])],
  };
}
