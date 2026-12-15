import { canonicalTaskRef, firstSentence, QUESTION_UNAVAILABLE, TASK_UNAVAILABLE, type WaitingTask } from "./sources/waiting";
import { DEFAULT_YES_FILTER } from "./studio/view";
import type { VigilSubjectView } from "../../../vigil/subjects-view";
import type { SourceEvent, SourceMail } from "./sources/command";
import type { RangerMap, RangerMapNode, RangerNeedsYou, RangerState } from "./sources/ranger";
import { laneHolderName, rangerItemKey, rangerTitles } from "./sources/ranger";
import { approvable, retryable } from "./actions";
import { agentQuestion, RULING_ACTION, type RulingExplanation } from "./ruling";
import { clock, DAY_MS, localDay, startOfDay } from "./time";
import { isUnimportant, isVip } from "./vips";
import { deadlineLine, deadlineToday } from "./deadline";
import { eventKey, UNIMPORTANT_REASON, upcomingMeetings, type ClassifierEvent, type MailCategory, type MailClassification } from "./classify";
import { assistantNameOf } from "./assistant-name";
import type { AreaPolicy, DeskAction, DeskArea, DeskItem, DeskItemKind, DeskLink } from "./types";
import { evidenceView, replySubject, suggestionLine, type EvidenceLinks } from "./mail-triage";
import { ACTION_LABEL, precedentLine } from "./mail-similar";
import { suspicionLine, suspicionOf, waivedSuspicion, type SuspicionContext } from "./mail-suspicion";
import type { UnsubscribeOffer } from "./mail-unsubscribe";
import { decisionSentence, type InvitationView } from "./mail-invitation";
import type { DeskPhrase, MailPhraseModifiers } from "./phrases";
import { contentFrom, type LocalSources } from "./source-boundary";

/** Which mail the Desk may hand to the assistant: personal mail needs the task writer and a task map, mail that must stay on this machine a local lane. */
export interface HandoffOffer {
  personal: boolean;
  local: boolean;
  localSources: LocalSources;
}

/** Whether a mail from this source offers the hand-off. `true` offers it on every mail. */
export function offersHandoff(offer: boolean | HandoffOffer | undefined, sourceId: string): boolean {
  if (typeof offer !== "object") return offer === true;
  return contentFrom(offer.localSources, [sourceId]).local ? offer.local : offer.personal;
}

export interface AreaRule extends DeskArea {
  repos: string[];
  goals: string[];
  policy?: AreaPolicy;
}

export interface RankInput {
  waitingTasks?: ReadonlyMap<string, WaitingTask>;
  now: number;
  subjects: VigilSubjectView[];
  ranger: RangerState | null;
  areas: AreaRule[];
  rangerActions?: boolean;
  conversations?: boolean;
  rulingActions?: boolean;
  hidden?: ReadonlySet<string>;
  goalActions?: GoalActionsInput;
  explanations?: ReadonlyMap<string, RulingExplanation>;
  escalationRulings?: ReadonlyMap<string, string | null>;
}

export interface GoalActionsInput {
  check: ReadonlySet<string>;
  checking: ReadonlySet<string>;
  pause: boolean;
  pausable: (goal: string) => boolean;
}

const action = (id: string, role: DeskAction["role"], wired: boolean): DeskAction => ({ id, role, wired });
const LOOK = action("detail", "secondary", true);
const LATER = action("snooze", "secondary", true);

export const isRegressedGoalCheck = (s: VigilSubjectView): boolean => s.vocab === "check" && s.goalId !== null && s.value === "regressed";

export function areaFor(areas: AreaRule[], repo: string | null, goalId: string | null): string | null {
  for (const a of areas) {
    if (goalId && a.goals.includes(goalId)) return a.id;
    if (repo && a.repos.some((r) => repo === r || repo.startsWith(r.endsWith("/") ? r : `${r}/`))) return a.id;
  }
  return null;
}

export function repoIsCloud(areas: AreaRule[], repo: string): boolean {
  const owners = areas.filter(area => areaFor([area], repo, null) !== null);
  return owners.length > 0 && owners.every(area => area.policy === "cloud");
}

export function goalShort(wording: string | null): string {
  if (!wording) return "A goal without a description";
  const head = (wording.split(/[:.;]/)[0] ?? wording).trim();
  const clause = (head.split(/,| (?:on|by|so|for|from|to the) /)[0] ?? head).trim();
  const short = clause.length >= 20 ? clause : head;
  if (short.length <= 48) return short;
  const cut = short.slice(0, 48);
  return `${cut.slice(0, cut.lastIndexOf(" ")).trimEnd()}…`;
}

export function ago(now: number, at: number): string {
  const diff = now - at;
  if (diff < 0) return "soon";
  const today = startOfDay(now);
  if (at >= today) return `today at ${clock(at)}`;
  if (at >= today - DAY_MS) return `yesterday at ${clock(at)}`;
  return `${Math.round(diff / DAY_MS)} days ago`;
}

export function asOf(now: number, at: number): string {
  const days = Math.round((startOfDay(now) - startOfDay(at)) / DAY_MS);
  if (days <= 0) return `as of ${clock(at)} today`;
  if (days === 1) return `as of ${clock(at)} yesterday`;
  if (days < 7) return `as of ${new Date(at).toLocaleDateString("en-GB", { weekday: "long" })} at ${clock(at)}`;
  return `as of ${days} days ago`;
}

export const repoName = (repo: string): string => repo.split("/").pop() ?? repo;

type Add = (item: DeskItem, entry?: RangerNeedsYou) => void;
type Titles = Map<string, { title: string; url?: string }>;

export const parsedOr = (iso: string | undefined, fallback: number): number => {
  const at = iso ? Date.parse(iso) : NaN;
  return Number.isFinite(at) ? at : fallback;
};

const issueLinks = (url: string | undefined) => (url ? [{ kind: "issue" as const, url }] : []);
export const mailLink = (url: string): DeskLink => ({ kind: "mail", url });

export function rankItems(input: RankInput): DeskItem[] {
  const items = new Map<string, DeskItem>();
  const titles: Titles = input.ranger ? new Map([...rangerTitles(input.ranger)].map(([ref, value]) => [canonicalTaskRef(ref), value])) : new Map<string, { title: string; url?: string }>();
  const listedTasks = new Set<string>();
  const add: Add = (item, entry) => {
    const ref = canonicalTaskRef(item.detail.refs[0] ?? "");
    const task = item.source === "ranger" ? input.waitingTasks?.get(ref) : undefined;
    if (task?.kind === "closed") return;
    if (item.source === "ranger" && listedTasks.has(rangerItemKey(ref))) return;
    if (item.source === "ranger") listedTasks.add(rangerItemKey(ref));
    const question = task?.kind === "open" ? task.question ?? item.question?.condition ?? item.question?.reason : undefined;
    const repo = ref.split("#")[0] ?? ref;
    const ruleCard = item.kind === "decision" || item.kind === "grilling";
    const withIssue = task?.kind === "open" ? {
      ...item,
      title: ruleCard ? item.title : `"${task.title}" needs you.`,
      why: questionWhy(nextAct(task, item.kind, question), repo),
      ...(question || !ruleCard ? questionPhrase(question, repo) : {}),
      detail: { ...item.detail, summary: question ?? item.detail.summary, links: issueLinks(task.url) },
    } : item;
    const enriched = entry && missingWorkspace(entry)
      ? workspaceCard(item, entry, task)
      : workspaceContext(withIssue, item, task, entry);
    const unavailable = item.kind === "grilling" && !input.conversations;
    const why = unavailable ? "Conversations are not set up on this stack." : enriched.why;
    if (!items.has(item.key)) items.set(item.key, {
      ...enriched,
      ...(unavailable ? { whyPhrase: { code: "ranger.conversations-unavailable" } as const, whyContent: undefined } : {}),
      ...(task?.kind === "unavailable" ? { whyContent: { ...enriched.whyContent, sourceStatusReason: task.reason } } : {}),
      why: task?.kind === "unavailable" ? `${why} ${task.reason}` : why,
    });
  };
  rangerNeedsYouItems(input, add);
  rangerMapItems(input, add);
  vigilItems(input, titles, (key) => listedTasks.has(key) || items.has(key) || (input.hidden?.has(key) ?? false), add);
  return [...items.values()].sort((a, b) => b.score - a.score || a.key.localeCompare(b.key));
}

function rulingAction(n: RangerNeedsYou, url: string | undefined, rulingActions: boolean): DeskAction {
  if (rulingActions && retryable(n)) return action(RULING_ACTION, "primary", true);
  return { ...action("open", "primary", url !== undefined), labelPhrase: { code: "ranger.ruling" }, ...(url ? { url } : {}) };
}

function workspaceContext(card: DeskItem, original: DeskItem, task?: WaitingTask, entry?: RangerNeedsYou): DeskItem {
  const condition = original.question?.condition;
  if (!entry || entry.queued || !condition || !/^provision\s/i.test(condition) || !/\bworktree\b/i.test(condition)) return card;
  const issue = task?.kind === "open" ? task.question : null;
  const why = ["Check whether the worker has a working copy of the project.", issue].filter(Boolean).join(" ");
  return {
    ...card, why, ...questionPhrase(why, entry.repo),
    suggestion: ["If a working copy is needed, ask whoever manages the workspace to prepare it.", card.suggestion].filter(Boolean).join(" "),
    detail: { ...card.detail, summary: original.detail.summary },
  };
}

function provisionRequest(condition: string | null | undefined): boolean {
  if (!condition) return false;
  const instruction = condition.trim().replace(/\s+/g, " ").replace(/\.$/, "")
    .replace(/ (?:for|in) [\w.-]+\/[\w.-]+$/i, "");
  return /^provision(?: and assign)? (?:a |the )?(?:(?:clean|dedicated|isolated|implementation|new|separate) ){0,4}(?:branch and )?(?:worktree|checkout|working copy)$/i.test(instruction);
}

export function missingWorkspace(entry: RangerNeedsYou): boolean {
  if (entry.queued) return false;
  const report = agentQuestion(entry.reason?.detail);
  if (!report) return false;
  if (report.condition && !provisionRequest(report.condition) && !/^restore (?:the )?(?:directory|worktree|checkout|working copy)\.?$/i.test(report.condition)) return false;
  const fact = report.reason.replace(/^(?:blocked|failed|error|setup):\s*/i, "").trim().replace(/\s+/g, " ")
    .replace(/\.$/, "").replace(/ (?:at \/[\w./-]+|for this task)$/i, "");
  return /^(?:the )?(?:assigned |local |required )?(?:worktree|checkout|working copy) (?:is missing|is absent|not found|does not exist)$/i.test(fact)
    || /^missing (?:worktree|checkout|working copy)$/i.test(fact)
    || /^(?:there is )?no (?:worktree|git checkout|working copy)$/i.test(fact)
    || /^(?:there is )?no (?:worktree|(?:git )?checkout|working copy) (?:found|(?:is )?available)$/i.test(fact)
    || /^this task has no (?:dedicated |assigned )?(?:worktree|checkout|working copy)(?: in the checkout)?$/i.test(fact);
}

const LATER_EFFECT = "Choosing later sets this card aside for now.";
const TASK_EFFECT = "Creating a task records a reminder without restarting the work.";

function workspaceCard(item: DeskItem, entry: RangerNeedsYou, task: WaitingTask | undefined): DeskItem {
  const why = "The worker needs a working copy of the project. Ask whoever manages the workspace to set up or restore that copy.";
  const links = task?.kind === "open" ? issueLinks(task.url) : item.detail.links;
  const issue = links.length ? " Opening the issue only shows the original request." : "";
  return {
    ...item,
    title: `"${task?.kind === "open" ? task.title : entry.title}" is blocked by a setup problem.`,
    why, ...questionPhrase(why, entry.repo),
    suggestion: `Details show the technical report.${issue} ${TASK_EFFECT} ${LATER_EFFECT}`,
    question: undefined,
    explanation: undefined,
    actions: [{ ...LOOK, role: "primary" }, LATER],
    detail: { ...item.detail, links },
  };
}

function rulingEffects(primary: DeskAction): string {
  const effect = primary.id === RULING_ACTION
    ? "Confirming records your answer and requests that the worker resume."
    : primary.wired ? "Opening the issue lets you read or answer it without restarting the work." : "No issue link or direct reply is available.";
  return `${effect} Details show the report. ${TASK_EFFECT} ${LATER_EFFECT}`;
}

function rangerNeedsYouItems({ now, ranger, areas, rangerActions = false, rulingActions = false, explanations }: RankInput, add: Add): void {
  for (const n of ranger?.needsYou ?? []) {
    const ref = `${n.repo}#${n.nodeId}`;
    const endedAt = parsedOr(n.endedAt, now);
    const ageDays = Math.max(0, (now - endedAt) / DAY_MS);
    const failed = n.status === "failed";
    const links = issueLinks(n.url);
    const base = { ...(n.endedAt ? { sourceRevision: n.endedAt } : {}), ...(n.dueAt && Number.isFinite(Date.parse(n.dueAt)) ? { dueAt: n.dueAt } : {}), key: rangerItemKey(ref), source: "ranger", area: areaFor(areas, n.repo, null), urgency: "waiting" as const };
    const behind = n.queued && ranger ? laneHolderName(ranger, n.queued.lane) : undefined;
    const queuedCard = n.queued
      ? {
          why: `Ranger queued the resume${behind ? ` behind "${behind}"` : ""}, at place ${n.queued.position}. It starts when the lane is free.`,
          whyPhrase: { code: "ranger.resume-queued", params: { position: n.queued.position, ...(behind ? { behind } : {}) } } as const,
          actions: [action("ranger.run-now", "primary", rangerActions && retryable(n)), LATER],
        }
      : {};
    const detail = {
      summary: n.reason?.detail ? `${n.reason.class ?? "Stopped"}: ${n.reason.detail}` : `The agent stopped (${n.status}).`,
      history: [`Stopped ${ago(now, endedAt)}`],
      refs: [ref, n.key],
      links,
    };
    if (n.reason?.class === "blocked") {
      const question = agentQuestion(n.reason.detail);
      const primary = rulingAction(n, n.url, rulingActions);
      const explanation = explanations?.get(rangerItemKey(ref));
      add({
        ...base, kind: "agent-blocked",
        title: `"${n.title}" waits for your ruling.`,
        why: `The agent in ${repoName(n.repo)} cannot go on without a decision from you.`,
        whyPhrase: { code: "ranger.blocked", params: { repo: repoName(n.repo) } },
        score: 65 - ageDays * 2,
        actions: [primary, LOOK, LATER],
        ...(!n.queued && !explanation ? { suggestion: rulingEffects(primary) } : {}),
        ...queuedCard,
        detail,
        ...(question ? { question } : {}),
        ...(explanation ? { explanation } : {}),
      }, n);
    } else {
      add({
        ...base, kind: "agent-failed",
        title: failed ? `An agent failed on "${n.title}".` : `An agent stopped on "${n.title}".`,
        why: `It stopped ${ago(now, endedAt)} in ${repoName(n.repo)}${failed ? ", and nothing moves until it is retried or parked" : ""}.`,
        whyPhrase: { code: "ranger.stopped", params: { repo: repoName(n.repo), endedAt: new Date(endedAt).toISOString(), failed } },
        score: (failed ? 60 : 40) - ageDays * 5,
        actions: [action("ranger.retry", "primary", rangerActions && retryable(n)), LOOK, action("ranger.park", "secondary", false)],
        ...queuedCard,
        detail,
      }, n);
    }
  }
}

interface MapNodeRule {
  kind: "decision" | "grilling";
  urgency: DeskItem["urgency"];
  score: number;
  title: (title: string) => string;
  why: (repo: string) => string;
  primary: DeskAction;
  wired: (input: RankInput, map: RangerMap, node: RangerMapNode) => boolean;
}

const MAP_NODE_RULES: { rule: MapNodeRule; nodes: (m: RangerMap) => RangerMapNode[] }[] = [
  {
    nodes: (m) => m.decisions ?? [],
    rule: {
      kind: "decision", urgency: "this-week", score: 45,
      title: (t) => `"${t}" waits for your go-ahead.`,
      why: (repo) => `Agents in ${repo} will not start it without you.`,
      primary: action("ranger.approve", "primary", false),
      wired: (input, map, node) => Boolean(input.rangerActions) && approvable(map, node),
    },
  },
  {
    nodes: (m) => m.grillings ?? [],
    rule: {
      kind: "grilling", urgency: "waiting", score: 25,
      title: (t) => `An agent wants to settle a question with you: "${t}"`,
      why: (repo) => `It blocks work in ${repo} until you have talked it through.`,
      primary: action("ranger.grill", "primary", false),
      wired: input => Boolean(input.conversations),
    },
  },
];

export function approvalBlocked(map: RangerMap, node: RangerMapNode): string | null {
  if (approvable(map, node)) return null;
  if (map.walk !== "full" || map.servedOnly === true) return "No agent builds this map; Ranger only shows it.";
  return "Ranger does not take an approval for it here. Look first to see what it needs.";
}

function rangerMapItems(input: RankInput, add: Add): void {
  const { ranger, areas, rangerActions = false } = input;
  for (const map of ranger?.maps ?? []) {
    for (const { rule, nodes } of MAP_NODE_RULES) {
      for (const node of nodes(map)) {
        const ref = `${map.repo}#${node.id}`;
        const blocked = rule.kind === "decision" && rangerActions ? approvalBlocked(map, node) : null;
        add({
          key: rangerItemKey(ref), kind: rule.kind, source: "ranger", rangerMap: { key: map.key, label: map.repo }, area: areaFor(areas, map.repo, null), urgency: rule.urgency,
          title: rule.title(node.title),
          why: blocked ?? rule.why(repoName(map.repo)),
          whyPhrase: blocked
            ? { code: map.walk !== "full" || map.servedOnly === true ? "ranger.map-read-only" : "ranger.approval-unavailable" }
            : { code: rule.kind === "decision" ? "ranger.approval-needed" : "ranger.discussion-needed", params: { repo: repoName(map.repo) } },
          score: rule.score,
          actions: blocked ? [{ ...LOOK, role: "primary" }, LATER] : [{ ...rule.primary, wired: rule.wired(input, map, node) }, LOOK, LATER],
          detail: { summary: node.title, history: [], refs: [ref, map.key], links: issueLinks(node.url) },
        });
      }
    }
  }
}

const CHECK_AGAIN = action("goal.check", "primary", true);
const PAUSE = action("goal.pause", "secondary", true);

function goalExtras(goals: GoalActionsInput | undefined, goalId: string): Pick<DeskItem, "goal" | "checking"> {
  return { goal: goalId, ...(goals?.checking.has(goalId) ? { checking: true } : {}) };
}

function vigilItems({ now, subjects, areas, goalActions, waitingTasks, explanations, escalationRulings }: RankInput, titles: Titles, listed: (key: string) => boolean, add: Add): void {
  const goalWording = new Map<string, string | null>();
  for (const s of subjects) if (s.goalId) goalWording.set(s.goalId, s.goalWording ?? goalWording.get(s.goalId) ?? null);
  const canCheck = (goalId: string): boolean => goalActions?.check.has(goalId) ?? false;
  const canPause = (goalId: string): boolean => (goalActions?.pause ?? false) && (goalActions?.pausable(goalId) ?? false);

  const seenEscalations = new Set<string>();
  for (const s of subjects) {
    if (s.healthy) continue;
    const refs = [s.subjectKey];
    if (isRegressedGoalCheck(s) && s.goalId) {
      const part = s.ref.split(".").pop() ?? "check";
      const wording = goalWording.get(s.goalId) ?? null;
      add({
        key: `vigil:${s.subjectKey}`, kind: "sensor", source: "vigil", area: areaFor(areas, null, s.goalId), urgency: "today",
        title: `The ${part} check for "${goalShort(wording)}" stopped working.`,
        why: `Without it, nobody can tell whether this goal is on track. It last ran ${ago(now, s.lastEndedAt)}.`,
        whyPhrase: { code: "goal.check-regressed", params: { lastRanAt: new Date(s.lastEndedAt).toISOString() } },
        score: 85,
        actions: [{ ...action("goal.check", "primary", canCheck(s.goalId)), labelPhrase: { code: "goal.run-check" } }, LOOK, LATER],
        detail: { summary: wording ?? "This goal has no description.", history: [`Last run ${ago(now, s.lastEndedAt)}`], refs: [s.goalId, ...refs], links: [] },
        ...goalExtras(goalActions, s.goalId),
      });
    } else if (s.vocab === "goal" && ["off-track", "at-risk", "stale"].includes(s.value)) {
      const goalId = s.goalId ?? s.ref;
      const state = s.value === "stale" ? "has had no news for too long" : s.value === "at-risk" ? "is at risk" : "is off track";
      const reading = asOf(now, s.lastEndedAt);
      add({
        key: `vigil:${s.subjectKey}`, attention: "update", kind: "goal", source: "vigil", area: areaFor(areas, null, goalId), urgency: "this-week",
        title: `"${goalShort(s.goalWording)}" ${state}.`,
        why: `This reading is ${reading}. ${s.goalWording ?? "Its description is not available, so open it to see which goal this is."}`,
        whyPhrase: { code: "goal.reading", params: { at: new Date(s.lastEndedAt).toISOString(), wordingAvailable: s.goalWording !== null } },
        ...(s.goalWording !== null ? { whyContent: { goalWording: s.goalWording } } : {}),
        score: s.value === "off-track" ? 75 : s.value === "at-risk" ? 70 : 55,
        actions: [canCheck(goalId) ? CHECK_AGAIN : { ...LOOK, role: "primary" }, ...(canPause(goalId) ? [PAUSE] : []), LATER],
        detail: { summary: s.goalWording ?? "This goal has no description.", history: [`Last report ${ago(now, s.lastEndedAt)}`], refs: [goalId, ...refs], links: [] },
        ...goalExtras(goalActions, goalId),
      });
    } else if (s.vocab === "escalation" && (s.value === "needs-principal" || s.value === "overdue")) {
      const ref = canonicalTaskRef(s.ref);
      if (listed(rangerItemKey(ref)) || seenEscalations.has(ref)) continue;
      seenEscalations.add(ref);
      const task = waitingTasks?.get(ref) ?? TASK_UNAVAILABLE;
      if (task.kind === "closed") continue;
      const known = task.kind !== "unavailable" ? task : titles.get(ref);
      const question = nextAct(task, "escalation");
      const repo = ref.split("#")[0] ?? ref;
      const key = `vigil:${s.subjectKey}`;
      const explanation = explanations?.get(key);
      const answerOnIssue = escalationRulings?.get(key) ?? (escalationRulings?.has(key) ? null : "Answer on the issue.");
      const summary = [question, answerOnIssue ?? "Answer from this card; your ruling is recorded on the graph node."].join(" ");
      add({
        key, kind: "escalation", source: "vigil", area: areaFor(areas, repo, null), urgency: "waiting",
        title: known ? `"${known.title}" needs you.` : `Task details are unavailable in ${repoName(repo)}.`,
        why: questionWhy(question, repo),
        ...questionPhrase(task.kind === "unavailable" ? null : task.question, repo),
        ...(task.kind === "unavailable" ? { whyContent: { sourceStatusReason: task.reason } } : {}),
        score: s.value === "needs-principal" ? 50 : 35,
        actions: [answerOnIssue === null ? action(RULING_ACTION, "primary", true) : action("detail", "primary", true), ...(answerOnIssue === null ? [LOOK] : []), LATER],
        detail: { summary, history: [`Escalated ${ago(now, s.lastEndedAt)}`], refs: [s.ref, ...refs], links: issueLinks(known?.url ?? escalationUrl(s.ref)) },
        ...(explanation ? { explanation } : {}),
      });
    }
  }
}

function questionWhy(question: string, repo: string): string {
  const sentence = firstSentence(question);
  return sentence.truncated ? sentence.text : `${sentence.text} In ${repoName(repo)}.`;
}

function nextAct(task: WaitingTask, kind: DeskItemKind, question?: string | null): string {
  if (task.kind === "unavailable") return `${task.reason} ${QUESTION_UNAVAILABLE}`;
  const explicit = task.question ?? question;
  if (explicit) return explicit;
  if (task.labels.includes("ranger:needs-eye")) return "Your eye is the check: look at the result and approve the close.";
  if (kind === "decision" || task.node?.kind === "decision") return "Approve it so agents can start, or look first to see the plan.";
  if (kind === "grilling" || task.node?.kind === "grilling") return "Talk it through with the agent to settle it.";
  if (task.node?.autonomy === "approve") return task.node.checkpointId
    ? `Check the result against ${task.node.checkpointId} and approve the close.`
    : "Check the result and approve the close.";
  if (task.node?.autonomy === "propose") return "Read the agent's proposal on the issue and accept or refuse it.";
  return QUESTION_UNAVAILABLE;
}

function questionPhrase(reason: string | null | undefined, repo: string): Pick<DeskItem, "whyPhrase" | "whyContent"> {
  return { whyPhrase: { code: "ranger.question", params: { repo: repoName(repo), questionAvailable: reason != null } }, ...(reason != null ? { whyContent: { reason } } : {}) };
}

export interface MailInput {
  now: number;
  mail: (SourceMail & { area: string | null; sourceId: string })[];
  events: ClassifierEvent[];
  vips: ReadonlySet<string>;
  yesFilter?: import("./mail-yes-filter").MailYesFilter;
  classified?: ReadonlyMap<string, MailClassification>;
  unimportant?: ReadonlySet<string>;
  trash?: boolean;
  archive?: boolean;
  spam?: boolean;
  draft?: boolean;
  links?: EvidenceLinks;
  onDesk?: ReadonlySet<string>;
  suspicion?: SuspicionContext;
  report?: boolean;
  studio?: boolean;
  handoff?: boolean | HandoffOffer;
  assistantName?: string;
  unsubscribe?: ReadonlyMap<string, UnsubscribeOffer>;
  invitations?: ReadonlyMap<string, InvitationView>;
}

const MIN_SHARED_MEETING_WORDS = 2;
const STOPWORDS = new Set(["agenda", "meeting", "update", "about", "with", "from", "your", "termin", "sitzung", "einladung", "invitation", "accepted", "re", "fw", "aw", "wg"]);
const words = (s: string): Set<string> =>
  new Set(s.toLowerCase().split(/[^\p{L}]+/u).filter((w) => w.length >= 4 && !STOPWORDS.has(w)));

function subjectDates(subject: string): string[] {
  const dates = subject.match(/\b(?:\d{4}-\d{1,2}-\d{1,2}|\d{1,2}\.\d{1,2}\.\d{4})\b/g) ?? [];
  return dates.map(date => {
    const parts = date.includes(".") ? date.split(".").reverse() : date.split("-");
    return parts.map(part => part.padStart(2, "0")).join("-");
  });
}

export function meetingFor(subject: string, events: SourceEvent[], now: number): SourceEvent | undefined {
  const subjectWords = words(subject);
  if (subjectWords.size < MIN_SHARED_MEETING_WORDS) return undefined;
  const dates = subjectDates(subject);
  let best: SourceEvent | undefined;
  let bestCount = MIN_SHARED_MEETING_WORDS - 1;
  for (const event of upcomingMeetings(events, now)) {
    if (dates.some(date => date !== localDay(Date.parse(event.start)))) continue;
    const shared = [...words(event.title)].filter(word => subjectWords.has(word)).length;
    if (shared > bestCount) {
      best = event;
      bestCount = shared;
    } else if (shared === bestCount) {
      best = undefined;
    }
  }
  return best;
}

const dayName = (at: number, now: number): string => {
  const days = Math.round((startOfDay(at) - startOfDay(now)) / DAY_MS);
  if (days === 0) return `today at ${clock(at)}`;
  if (days === 1) return `tomorrow at ${clock(at)}`;
  return `${new Date(at).toLocaleDateString("en-GB", { weekday: "long" })} at ${clock(at)}`;
};

const CATEGORY_SCORE: Record<MailCategory, number> = { meeting: 25, action: 50, reply: 45, fyi: 25, bulk: 15 };
const LINKED_MEETING_SCORE = 55;
const sentence = (s: string): string => (/[.!?]$/.test(s) ? s : `${s}.`);

interface MailVerdict {
  eventKey?: string;
  score: number;
  pressing: boolean;
  why: string | null;
  whyPhrase?: Extract<DeskPhrase, { code: "mail.meeting-linked" | "mail.meeting-possible" | "mail.unimportant" }>;
  whyContent?: DeskItem["whyContent"];
  sorted?: MailCategory;
}

function verdictFor(m: SourceMail, input: MailInput): MailVerdict {
  const { now, events, classified } = input;
  const c = classified?.get(m.id);
  if (!c) {
    const meeting = meetingFor(m.subject, events, now);
    if (!meeting) return { score: 15, pressing: false, why: null };
    return { score: LINKED_MEETING_SCORE, pressing: true, why: `It may be about "${meeting.title}" ${dayName(Date.parse(meeting.start), now)}.`, whyPhrase: { code: "mail.meeting-possible", params: { meetingStart: new Date(meeting.start).toISOString() } }, whyContent: { meetingTitle: meeting.title } };
  }
  const linked = c.meetingKey && c.category !== "bulk" ? upcomingMeetings(events, now).find((e) => eventKey(e) === c.meetingKey) : undefined;
  const reason = sentence(c.reason);
  if (linked) {
    return {
      eventKey: eventKey(linked),
      score: LINKED_MEETING_SCORE,
      pressing: true,
      why: `${reason} The meeting is ${dayName(Date.parse(linked.start), now)}.`,
      whyPhrase: { code: "mail.meeting-linked", params: { meetingStart: new Date(linked.start).toISOString() } },
      whyContent: { reason: c.reason, meetingTitle: linked.title },
      sorted: c.category,
    };
  }
  return { score: CATEGORY_SCORE[c.category], pressing: c.category === "action" || c.category === "reply", why: reason, whyContent: { reason: c.reason }, sorted: c.category };
}

const SEEN = action("mail.seen", "primary", true);
const DELETE = action("mail.trash", "secondary", true);
const ARCHIVE = action("mail.archive", "secondary", true);
const SPAM = action("mail.spam", "secondary", true);
const UNIMPORTANT = action("mail.unimportant", "secondary", true);
const REPORT = action("mail.report", "secondary", true);
const NOT_PHISHING = action("mail.trust", "secondary", true);
const TO_STUDIO = action("mail.studio", "secondary", true);
const toAssistant = (name: string): DeskAction => ({ ...action("mail.assistant", "secondary", true), labelPhrase: { code: "mail.assistant", params: { name } } });
const SNOOZE = action("mail.snooze", "secondary", true);
const SUSPICIOUS_SCORE = 70;
const ACCEPT = action("invite.accept", "primary", true);
const DECLINE = action("invite.decline", "secondary", true);
const PROPOSE = action("invite.propose", "secondary", true);
const INVITE_SOON_MS = 3 * DAY_MS;

function inviteLead(invite: InvitationView | undefined, invited: boolean, canDraft: boolean): DeskAction[] {
  if (invite) {
    const answered = invite.decision && invite.decision.status !== "failed";
    if (answered || !invite.canReply) return [];
    return [ACCEPT, DECLINE, ...(canDraft ? [PROPOSE] : [])];
  }
  return invited && canDraft ? [ACCEPT, DECLINE] : [];
}

function inviteWhy(invite: InvitationView, now: number): string {
  const head = `${invite.organizer} invites you to "${invite.summary}", ${invite.when}.`;
  if (invite.decision) return `${head} ${decisionSentence(invite.decision, ago(now, invite.decision.at))}`;
  if (!invite.attendee) return `${head} You are not listed as an attendee, so the Desk does not answer it.`;
  return `${head} ${invite.conflictLine}`;
}
const SHOW_MEETING = action("meeting.show", "primary", true);
const unsubscribeAction = (offer: UnsubscribeOffer): DeskAction => {
  if (offer.kind === "one-click") return { ...action("mail.unsubscribe", "secondary", true), target: offer.host };
  if (offer.kind === "page") return { ...action("mail.unsubscribe.page", "secondary", true), target: offer.host, url: offer.url };
  return action("mail.unsubscribe.rule", "secondary", true);
};

const unsubscribeLine = (offer: UnsubscribeOffer, now: number): string => {
  if (offer.kind === "rule") return `You unsubscribed ${ago(now, offer.at)} via ${offer.host}, and its mail still arrives.`;
  const left = `You archived or deleted ${offer.dismissed} of its mails unread.`;
  if (offer.kind === "page") return `${left} Its unsubscribe page is ${offer.url}; the Desk does not open it for you.`;
  return offer.failed ? `${left} The last unsubscribe attempt failed: ${offer.failed}.` : `${left} It offers a one-click unsubscribe via ${offer.host}.`;
};

const UNIMPORTANT_VERDICT: MailVerdict = { score: CATEGORY_SCORE.bulk, pressing: false, why: UNIMPORTANT_REASON, whyPhrase: { code: "mail.unimportant", params: {} }, sorted: "bulk" };

interface MailWhyInput {
  verdict: MailVerdict;
  vip: boolean;
  sender: string;
  receivedAt: number;
  learned: string | null;
  triage: MailClassification | undefined;
  unsubscribe: UnsubscribeOffer | undefined;
  invite: InvitationView | undefined;
}

function mailWhyPhrase({ verdict, vip, sender, receivedAt, learned, triage, unsubscribe, invite }: MailWhyInput): Partial<DeskItem> {
  if (invite) return { whyPhrase: { code: "mail.invitation", params: {
    start: new Date(invite.start).toISOString(), attendee: invite.attendee,
    ...(invite.decision ? { reply: invite.decision.reply, status: invite.decision.status, decidedAt: new Date(invite.decision.at).toISOString() } : {}),
  } } };
  const modifiers: MailPhraseModifiers = {
    ...(vip ? { vip: sender } : {}),
    ...(unsubscribe ? { unsubscribeKind: unsubscribe.kind, unsubscribeHost: unsubscribe.host } : {}),
    ...(unsubscribe?.kind === "rule" ? { unsubscribeAt: new Date(unsubscribe.at).toISOString() } : {}),
    ...(unsubscribe && unsubscribe.kind !== "rule" ? { dismissed: unsubscribe.dismissed } : {}),
    ...(unsubscribe?.kind === "one-click" ? { unsubscribeFailed: Boolean(unsubscribe.failed) } : {}),
  };
  const whyContent = {
    ...(!learned && (!vip || verdict.sorted) ? verdict.whyContent : {}),
    ...(unsubscribe?.kind === "page" ? { unsubscribeUrl: unsubscribe.url } : {}),
    ...(unsubscribe?.kind === "one-click" && unsubscribe.failed ? { unsubscribeFailure: unsubscribe.failed } : {}),
  };
  if (learned && triage?.predictedAction && triage.precedents) {
    const matching = triage.precedents.items.filter(p => p.action === triage.predictedAction);
    return {
      whyPhrase: { code: "mail.precedent", params: {
        action: triage.predictedAction, basis: triage.precedents.basis, count: matching.length, ...modifiers,
      } },
      whyContent: {
        ...whyContent,
        ...(triage.precedents.note ? { precedentNote: triage.precedents.note } : {}),
        precedentSenders: matching.map(p => p.sender),
      },
    };
  }
  const content = Object.keys(whyContent).length ? { whyContent } : {};
  if (verdict.whyPhrase && (!vip || verdict.sorted)) return { ...content, whyPhrase: withMailModifiers(verdict.whyPhrase, modifiers) };
  const arrived = !verdict.why || (vip && !verdict.sorted);
  if (vip) return { ...content, whyPhrase: { code: "mail.vip", params: { target: sender, ...(arrived ? { receivedAt: new Date(receivedAt).toISOString() } : {}), ...modifiers } } };
  if (arrived) return { ...content, whyPhrase: { code: "mail.received", params: { receivedAt: new Date(receivedAt).toISOString(), ...modifiers } } };
  return { ...content, ...(unsubscribe ? { whyPhrase: { code: "mail.unsubscribe", params: modifiers } as const } : {}) };
}

function withMailModifiers<T extends NonNullable<MailVerdict["whyPhrase"]>>(phrase: T, modifiers: MailPhraseModifiers): T {
  return { ...phrase, params: { ...phrase.params, ...modifiers } };
}

export function mailItems(input: MailInput): DeskItem[] {
  const { now, mail, vips, classified, unimportant = new Set<string>(), trash = false, archive = false, spam = false, draft = false, links = {}, onDesk = new Set<string>(), report = false, studio = false, handoff = false } = input;
  const suspicion = input.suspicion ?? { vips, vipNames: new Map<string, string>(), ownDomains: [] };
  return mail.map((m): DeskItem => {
    const sender = m.from.name ?? m.from.address;
    const classifierSaid = classified?.get(m.id)?.suspicious === true;
    const reasons = suspicionOf(m, suspicion, classifierSaid);
    if (reasons.length > 0) return suspiciousItem(m, reasons, input, { spam, report });
    const waived = waivedSuspicion(m, suspicion, classifierSaid);
    const vip = isVip(vips, m.from.address);
    const unsubscribe = vip ? undefined : input.unsubscribe?.get(m.id);
    const marked = isUnimportant(unimportant, vips, m.from.address);
    const verdict = marked ? UNIMPORTANT_VERDICT : verdictFor(m, input);
    const quiet = trash && (verdict.sorted === "fyi" || verdict.sorted === "bulk");
    const triage = marked ? undefined : classified?.get(m.id);
    const showMeeting: DeskAction[] = triage?.suggestedAction === "link-meeting" && verdict.eventKey && onDesk.has(verdict.eventKey) && !quiet ? [{ ...SHOW_MEETING, target: verdict.eventKey }] : [];
    const predicted = triage?.predictedAction;
    const learned = predicted && triage.precedents ? precedentLine(predicted, triage.precedents) : null;
    const archiveFirst = archive && (predicted ? predicted === "archive" : triage?.suggestedAction === "archive") && showMeeting.length === 0;
    const spamFirst = spam && predicted === "junk" && showMeeting.length === 0;
    const trashFirst = trash && predicted === "trash" && showMeeting.length === 0;
    const moveFirst = archiveFirst || spamFirst || trashFirst;
    const suggestion = learned || showMeeting.length > 0 || (triage?.suggestedAction === "archive" && !archiveFirst) ? undefined : suggestionLine(triage?.suggestedAction);
    const evidence = triage?.evidence ? evidenceView(triage.evidence, onDesk, links) : [];
    const receivedAt = parsedOr(m.receivedAt, now);
    const ageDays = Math.max(0, (now - receivedAt) / DAY_MS);
    const arrived = `It arrived ${ago(now, receivedAt)}.`;
    const plainWhy = vip ? `${sender} is on your VIP list. ${learned ?? (verdict.sorted && verdict.why ? verdict.why : arrived)}` : learned ?? verdict.why ?? arrived;
    const why = unsubscribe ? `${plainWhy} ${unsubscribeLine(unsubscribe, now)}` : plainWhy;
    const canDraft = draft && Boolean(m.account);
    const replyFirst = canDraft && (predicted ? predicted === "reply" : triage?.suggestedAction === "reply" && !quiet) && showMeeting.length === 0;
    const seenFirst = quiet && !moveFirst && predicted !== "keep" && !replyFirst;
    const open: DeskAction[] = m.url ? [{ ...action("open", seenFirst || moveFirst || showMeeting.length > 0 || replyFirst ? "secondary" : "primary", true), url: m.url }] : [];
    const firstName = m.from.name?.split(" ")[0];
    const always: DeskAction[] = vip ? [] : [{ ...action("vip.add", "secondary", true), target: m.from.address, labelPhrase: { code: "vip.add", params: { ...(firstName === undefined ? {} : { name: firstName }) } } }];
    const reply = action("mail.draft", replyFirst ? "primary" : "secondary", true);
    const replyLead = replyFirst ? [reply] : [];
    const replyTail = canDraft && !replyFirst ? [reply] : [];
    const lead = archiveFirst ? [{ ...ARCHIVE, role: "primary" as const }] : spamFirst ? [{ ...SPAM, role: "primary" as const }] : trashFirst ? [{ ...DELETE, role: "primary" as const }] : seenFirst ? [SEEN] : [];
    const moves = [...(archive && !archiveFirst ? [ARCHIVE] : []), ...(trash && !trashFirst && !seenFirst ? [DELETE] : []), ...(spam && !spamFirst ? [SPAM] : [])];
    const invite = input.invitations?.get(m.id);
    const inviting = inviteLead(invite, triage?.commitment === "invitation", canDraft);
    const rest = [...lead, ...(unsubscribe ? [unsubscribeAction(unsubscribe)] : []), ...showMeeting, ...replyLead, ...open, ...moves, ...(vip || marked ? [] : [UNIMPORTANT]), ...replyTail, ...(studio ? [TO_STUDIO] : []), ...(offersHandoff(handoff, m.sourceId) ? [toAssistant(assistantNameOf(input))] : []), SNOOZE];
    const offered = inviting.length > 0 ? [...inviting, ...rest.map((a) => ({ ...a, role: "secondary" as const }))] : rest;
    const history = [`Received ${ago(now, receivedAt)}${m.account ? ` in your ${m.account} mailbox` : ""}`];
    const deadline = m.dueAt ? { dueAt: m.dueAt, dueFrom: "source" as const } : triage?.deadline ? { dueAt: triage.deadline, dueFrom: "classifier" as const } : null;
    const deadlineSays = deadline ? deadlineLine(deadline.dueAt, deadline.dueFrom) : null;
    if (deadlineSays) history.push(deadlineSays);
    const dueToday = deadlineToday(deadline?.dueAt, now);
    if (invite) history.push(`Invitation: "${invite.summary}", ${invite.when}${invite.location ? `, ${invite.location}` : ""}, from ${invite.organizer}${invite.recurring ? "; it repeats" : ""}.`);
    if (invite?.decision) history.push(decisionSentence(invite.decision, ago(now, invite.decision.at)));
    const soon = invite !== undefined && !invite.decision && Date.parse(invite.start) - now < INVITE_SOON_MS;
    if (waived.length > 0) history.push(`The Desk would flag it (${waived.map((r) => r.text.replace(/\.$/, "")).join("; ")}), but you said mail like this from ${m.from.address} is not phishing.`);
    if (verdict.sorted) history.push(`The mail classifier sorted it as ${verdict.sorted}.`);
    if (triage && (!triage.commitment || triage.commitment === "unknown")) history.push("Whether this mail asks for a new commitment has not been established.");
    if (triage?.precedents?.note) history.push(`Similar past mail was ${triage.precedents.note}.`);
    const precedents = triage?.precedents?.items.map(({ subject, at, action: done, correction }) => ({ subject, at, action: ACTION_LABEL[done], ...(correction ? { correction } : {}) })) ?? [];
    return {
      key: `mail:${m.id}`,
      sourceRevision: m.receivedAt,
      ...(deadline ?? {}),
      attention: verdict.sorted === "fyi" || verdict.sorted === "bulk" ? "update" : "action",
      kind: "mail",
      source: m.sourceId,
      area: m.area,
      urgency: vip || verdict.pressing || soon || dueToday ? "today" : "waiting",
      title: `${sender} wrote: "${m.subject}"`,
      why: invite ? inviteWhy(invite, now) : why,
      ...mailWhyPhrase({ verdict, vip, sender, receivedAt, learned, triage, unsubscribe, invite }),
      score: (vip ? 80 : verdict.score) - ageDays * 5,
      actions: offered.slice(0, 3),
      more: [...always, ...offered.slice(3)],
      detail: {
        summary: triage?.summary ?? m.firstParagraph ?? m.subject,
        history,
        refs: [m.from.address, m.id],
        links: [...(m.url ? [mailLink(m.url)] : []), ...(unsubscribe?.kind === "page" ? [{ kind: "unsubscribe-page" as const, url: unsubscribe.url }] : [])],
        ...(evidence.length > 0 ? { evidence } : {}),
        ...(precedents.length > 0 ? { precedents } : {}),
      },
      ...(m.firstParagraph ? { excerpt: m.firstParagraph } : {}),
      ...(suggestion ? { suggestion } : {}),
      ...(verdict.eventKey ? { eventKey: verdict.eventKey } : {}),
      ...(canDraft ? { reply: { to: m.from.name ? `${m.from.name} <${m.from.address}>` : m.from.address, subject: replySubject(m.subject) } } : {}),
      ...((invite || triage?.commitment === "request" || triage?.commitment === "invitation") ? { yesFilter: input.yesFilter ?? { questions: [...DEFAULT_YES_FILTER], commitments: [], problems: [] } } : {}),
      ...(invite ? { invitation: invite } : {}),
      since: receivedAt,
    };
  });
}

function suspiciousItem(m: MailInput["mail"][number], reasons: ReturnType<typeof suspicionOf>, input: MailInput, can: { spam: boolean; report: boolean }): DeskItem {
  const { now } = input;
  const receivedAt = parsedOr(m.receivedAt, now);
  const ageDays = Math.max(0, (now - receivedAt) / DAY_MS);
  const triage = input.classified?.get(m.id);
  const spam: DeskAction[] = can.spam ? [{ ...SPAM, role: "primary" }] : [];
  const report: DeskAction[] = can.report ? [REPORT] : [];
  const open: DeskAction[] = m.url ? [{ ...action("open", spam.length > 0 ? "secondary" : "primary", true), url: m.url }] : [];
  const offered = [...spam, ...report, ...open, LOOK, NOT_PHISHING, SNOOZE];
  return {
    key: `mail:${m.id}`,
    sourceRevision: m.receivedAt,
    kind: "mail",
    source: m.sourceId,
    area: m.area,
    urgency: "today",
    title: `${m.from.name ?? m.from.address} wrote: "${m.subject}"`,
    why: suspicionLine(reasons),
    whyPhrase: { code: "mail.suspicious" },
    score: SUSPICIOUS_SCORE - ageDays * 5,
    actions: offered.slice(0, 3),
    more: offered.slice(3),
    detail: {
      summary: triage?.summary ?? m.firstParagraph ?? m.subject,
      history: [`Received ${ago(now, receivedAt)}${m.account ? ` in your ${m.account} mailbox` : ""} from ${m.from.address}`],
      refs: [m.from.address, m.id],
      links: m.url ? [mailLink(m.url)] : [],
      suspicion: reasons.map((r) => r.text),
    },
    ...(m.firstParagraph ? { excerpt: m.firstParagraph } : {}),
    suspicious: true,
    since: receivedAt,
  };
}

function escalationUrl(ref: string): string | undefined {
  const parts = /^(?:github:github\.com\/)?([\w.-]+\/[\w.-]+)#([1-9]\d*)$/.exec(ref);
  return parts ? `https://github.com/${parts[1]}/issues/${parts[2]}` : undefined;
}
