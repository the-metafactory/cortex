import { exercisePortfolioPlan } from "../src/surface/mc/desk/fixtures/portfolio-plan";
import { runWithTemporaryHome } from "./probe-temp-home";

await runWithTemporaryHome(import.meta.path, async () => {
  await exercisePortfolioPlan();
  console.log("Verified private Desk planning, unchanged Balance share, missing cost, alternate drift, replay and restart.");
});
