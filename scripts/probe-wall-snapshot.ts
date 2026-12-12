import { runWithTemporaryHome } from "./probe-temp-home";
import { exerciseWallSnapshot } from "../src/surface/mc/testing/wall-snapshot-scenario";

await runWithTemporaryHome(import.meta.path, async () => {
  await exerciseWallSnapshot();
  console.log("Wall v1 verified Public, Office, Personal, visible changes, hidden silence, downgrade during a read, revocation and independent Day access.");
});
