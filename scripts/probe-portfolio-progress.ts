import assert from "node:assert/strict";
import { portfolioProgress } from "../src/surface/mc/desk/portfolio-progress";
import { runWithTemporaryHome } from "./probe-temp-home";

await runWithTemporaryHome(import.meta.path, async () => {
  const publishedTo = ["public"];
  const projects = [
    ["Ptop", null], ["Pleft", "Ptop"], ["Pright", "Ptop"], ["Pshared", "Pleft"], ["Phidden", "Ptop"],
  ].map(([id, parent]) => ({
    id, parent, contributesTo: id === "Pshared" ? ["Pright"] : [], effectiveGoals: ["G1"],
  }));
  const source = { version: 1, coverage: { projects: "ready" }, projects };
  const records = [...projects.map(row => row.id), "G1", "M1"]
    .map(id => ({ id, publishedTo: id === "Phidden" ? ["personal"] : publishedTo }));
  const links = [
    ["Pshared", "Pleft"], ["Pshared", "Pright"], ["Pleft", "Ptop"], ["Pright", "Ptop"],
    ["Phidden", "Ptop"], ["Pshared", "G1"], ["Phidden", "G1"], ["G1", "M1"],
  ].map(([from, to]) => ({ from, to, publishedTo }));
  const work = ["Pshared", "Phidden"].map(id => ({ id, publishedTo, completed: true, projects: [{ id, publishedTo }] }));
  const read = () => portfolioProgress({ kind: "unregistered" }, { source, records, links, work }, Date.now());
  const initial = read();
  assert.deepEqual(initial, ["Ptop", "Pleft", "Pright", "Pshared", "G1", "M1"].map(id => ({
    id, total: 1, completed: 1, unknown: 0, progress: 1,
  })));
  for (const row of work) if (row.id === "Phidden") row.completed = false;
  assert.deepEqual(read(), initial);
  assert.equal(portfolioProgress(null, { source, records, links, work }, Date.now()), null);
  console.log("One completed item across the diamond, goal and mission. No change after hidden work changed. Invalid authority denied.");
});
