import { runWithTemporaryHome } from "./probe-temp-home";
import { exerciseWallLayouts } from "../src/surface/mc/testing/wall-layout-scenario";

await runWithTemporaryHome(import.meta.path, async () => {
  await exerciseWallLayouts();
  console.log("Wall layouts passed save, remote edit, conflict, display denial, restart replay, reset and revocation.");
});
