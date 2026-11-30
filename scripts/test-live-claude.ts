import { LIVE_CLAUDE_ENV } from "../src/common/live-claude-env";

const LIVE_CLAUDE_SUITES = [
  "src/runner/__tests__/cc-session-macos-sandbox-e2e.test.ts",
  "src/runner/__tests__/session-sandbox-macos-strict.test.ts",
];

if (!Bun.which("claude")) {
  process.stderr.write("test:live-claude needs the `claude` binary on PATH; the live acceptance suites would be skipped.\n");
  process.exit(1);
}

const run = Bun.spawnSync(["bun", "scripts/test.ts", ...LIVE_CLAUDE_SUITES, ...process.argv.slice(2)], {
  env: { ...process.env, [LIVE_CLAUDE_ENV]: "1" },
  stdio: ["inherit", "inherit", "inherit"],
});
process.exit(run.exitCode ?? 1);
