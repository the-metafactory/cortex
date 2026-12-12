import { test } from "bun:test";
import { exerciseWallLayouts } from "../testing/wall-layout-scenario";

test("Wall layouts enforce management across both listeners and restart", exerciseWallLayouts);
