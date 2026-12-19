import type { Database } from "bun:sqlite";
import { prepareTransition } from "./prepared";
import { composeDesk, type DeskRuntime, type DeskVigilSource } from "./compose";
import { rangerActionsReady } from "./actions";
import { runCapabilityInstalls } from "./routine-install";
import { runAutonomy } from "./autonomy";
import { heldDuringMeeting, pushInterrupts, startInterruptLoop, type DeskTransport, type InterruptLoop } from "./interrupt";

export function startDeskPushes(
  db: Database,
  runtime: DeskRuntime,
  vigil: DeskVigilSource | undefined,
  transport: () => DeskTransport | null,
): InterruptLoop | null {
  const options = runtime.options;
  const rules = options?.interruptions;
  if (!options?.enabled || !rules || rules.transport === "none") return null;
  return startInterruptLoop(rules.everySeconds * 1000, async () => {
    const view = await composeDesk(db, options, vigil, {
      ...(runtime.now ? { now: runtime.now() } : {}),
      skipPrepared: true,
      handled: runtime.ledger,
      ...(runtime.mailClassifier ? { mailClassifier: runtime.mailClassifier } : {}),
      ...(runtime.localMailClassifier ? { localMailClassifier: runtime.localMailClassifier } : {}),
      ...(runtime.sourceCache ? { sourceCache: runtime.sourceCache } : {}),
      ...(runtime.sourceChecks ? { sourceChecks: runtime.sourceChecks } : {}),
      ...(runtime.recentWrites ? { recentWrites: runtime.recentWrites } : {}),
      ...(runtime.adapterAttention ? { adapterAttention: runtime.adapterAttention } : {}),
      waitingTasks: runtime.waitingTasks,
      ...(runtime.rulingExplain ? { rulingExplain: runtime.rulingExplain } : {}),
    });
    await pushInterrupts(db, heldDuringMeeting(view.items, view.calendarAvailability, view.generatedAt), rules.transport, transport(), view.generatedAt);
    if (options.preparation) prepareTransition(db, view, options.preparation, rules.everySeconds);
  });
}

const AUTONOMY_EVERY_MS = 30_000;

export function startDeskAutonomy(db: Database, runtime: DeskRuntime, every = AUTONOMY_EVERY_MS): InterruptLoop | null {
  const options = runtime.options;
  if (!options?.enabled || !rangerActionsReady(options) && !options.routines?.capabilityBuild?.install) return null;
  return startInterruptLoop(every, async () => {
    if (rangerActionsReady(options)) await runAutonomy({ db, rangerUrl: options.rangerUrl, cli: options.rangerCli, ledger: runtime.ledger });
    if (options.routines) await runCapabilityInstalls(db, options.routines, runtime.routineCapabilities ?? (() => new Set()));
  });
}
