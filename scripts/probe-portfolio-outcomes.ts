import { exercisePortfolioOutcomes } from "../src/surface/mc/desk/fixtures/portfolio-outcomes";
import { runWithTemporaryHome } from "./probe-temp-home";

await runWithTemporaryHome(import.meta.path, async () => {
  await exercisePortfolioOutcomes();
  console.log("Verified private trials, shared goal isolation, zero versus unknown minutes, durable replay and goal withdrawal.");
});
