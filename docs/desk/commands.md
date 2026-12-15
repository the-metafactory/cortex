# Desk command contracts

Cortex runs Desk commands as argument arrays without a shell. Sources print one JSON object on stdout. Other commands receive one JSON object on stdin, followed by EOF, except the routine commands described below. Diagnostic messages belong on stderr.

The config reference lists [timeouts and command locations](configuration.md). Commands must be available to the daemon's user and environment. The example implementations are in [cortex-desk-adapters](https://github.com/the-metafactory/cortex-desk-adapters/blob/main/EXAMPLES.md).

## Routines

The Desk appends `--request <text> --json` to `routines.composer`. The command prints Pulse's typed compose result: `status: complete` with `yaml`, `status: no-match` with `message`, or `status: invalid` with `findings`. A complete result exits 0. Missing capabilities produce a refusal card without Confirm. The preview shows the actual composed steps and the schedule in the configured timezone.

`scripts/desk-compose.ts` wraps the shared Pulse composer with `--catalog-file`, `--model-url`, `--model` and `--api-key-env`. It reads exact active action paths from the trusted snapshot. It excludes LLM actions without a configured runtime model and action-level agent calls whose capabilities the Desk cannot inspect. It never queries Arc at runtime.

Built-in agent and tribunal steps require fresh online local capability declarations from Cortex's existing agent-presence registry. Preview, Confirm and promotion check those declarations. Targeted or federated agents, gates and research steps are refused because this presence check cannot establish their execution providers. Sovereignty fields remain unchanged in the stored YAML.

Supported schedules start with `every minute`, `every N minutes`, `every hour`, `every N hours`, or a day phrase with an explicit time. Examples include `every Friday at 17:00, …`, `every weekday at 9am, …` and `every day at 08:30, …`. Minute intervals must divide 60 evenly and stay below 60. Hour intervals must divide 24 evenly and stay below 24. Other intervals show a refusal so a cron boundary cannot shorten the frequency shown on the card.

Elapsed minute/hour intervals use UTC so daylight-saving changes do not change their duration. Named clock times use the configured timezone, which appears on the card. The schedule does not promise a delay from Confirm to its first fire.

Confirm sends the server-held proposal to `routines.reflex` through `routine add --flow-file <temporary-path>` with policy `approve` and the configured target. Reflex's JSON policy is `approval`. Composer YAML annotations stay intact. When the composer omits `input`, the Desk appends the original request as `request`, `scenario` and `text` initial fields. An explicit composer input remains unchanged.

The Desk reads `routine list --json`, `pending --json` and `history --limit 200 --json`. Approve and Deny call `approve <decision-id> --json` and `deny <decision-id> --json`. **Handle this yourself** calls `routine set-policy <id> auto --json`. **Stop** returns the policy to `approve`. **Remove** calls `routine remove <id> --json`; Reflex removes its owned flow too.

Confirm and routine controls keep durable request receipts. A definite daemon refusal permits retry after the cause is repaired. A lost reply triggers state reconciliation without resending the write. **Check pending change** retries that reconciliation. A dispatch receipt means Reflex dispatched the flow; execution outcomes appear separately in Mission Control.

### Capability writers

When `routines.capabilityBuild` is set and the principal chooses **Build this capability**, the Desk runs `capabilityBuild.writer` once per missing capability. It writes one JSON object to stdin:

| Field | Meaning |
|---|---|
| `requestId` | The Desk's request id. |
| `capability` | The missing capability, such as `compose.judgment`. |
| `steps` | The composed steps that need it: `label`, `prompt` and `sovereignty` (`model_class`, `frontier_ok`, `data_residency`, each present only when the flow sets it). |
| `request` | The text the principal typed. |
| `yaml` | The composed flow. |
| `map` | `capabilityBuild.map`. |
| `budget` | `{ tokens, invocations, minutes }` from the configuration. |
| `template` | `capabilityBuild.template`, present only when configured. |

The writer prints one JSON object, `{ "ref": "owner/repo#123", "url": "https://…", "existing": false }`, and exits 0. `existing: true` means an open node for that capability was already on the map and nothing new was filed. A non-zero exit, a timeout (`routines.timeoutSeconds`) or output that does not match this shape records nothing for that capability. The card names the capability and the reason, and a retry with the same request id may file it. The Desk stores each returned `ref` on the routine draft. A second confirm of the same request id calls no writer and returns the stored result.

`scripts/desk-capability-node.ts` is the shipped writer. It finds an open node by the exact last body line `desk-capability:<capability>` under the label `desk-capability`, and otherwise files a node with `soma graph add <root> --kind build --autonomy auto --once desk-capability:<capability> --label desk-capability` plus the budget flags. A closed node with the marker is never reused. The body comes from the template, which accepts `{{capability}}`, `{{request}}`, `{{criteria}}` and `{{flow}}`. soma files an `auto` node only with a probe, so the writer needs at least one `--probe <json>` argument, and it can take several. Each one is a soma probe in which `{capability}` becomes the capability and `{slug}` becomes the capability in lowercase with dashes. For example, `--probe '{"type":"artifact-exists","path":"capabilities/{slug}/index.ts","atRef":"main"}'` is met once the capability is merged on `main`. `--template <path>` overrides `capabilityBuild.template`. Which probe proves a capability depends on the target repository, so it belongs to the configuration. `soma` must be on the daemon's PATH, or set `SOMA_BIN`. The request text goes into the node body, so file nodes only on a map that you control.

### Build start and status commands

<!-- glossary-ignore: node -->
<!-- glossary-ignore: agent -->
<!-- glossary-ignore: daemon -->
<!-- glossary-ignore: path -->
<!-- glossary-ignore: message -->
<!-- glossary-ignore: run -->

`capabilityBuild.start` runs after the writer files a node that was not already filed. A node that the writer reused (`existing: true`) is not started again. Exit code 0 means the build was started. Any other exit, a timeout or a failure to run the command leaves the filing in place and shows **Not started: <reason>** on the routine draft. The reason is the last line of the command's output. The node stays on the map's frontier, so the next walk can pick it up. The command runs with `routines.timeoutSeconds`. With Ranger it is `ranger build-now {id} --map {map}`.

`capabilityBuild.status` runs once for each filed node on every routine read, with `routines.readTimeoutSeconds` and at most four at a time. A node that several drafts share is read once. It prints one JSON object on stdout and exits 0:

| Field | Meaning |
|---|---|
| `state` | One of `filed`, `building`, `in-review`, `merged`, `failed`. |
| `reason` | Optional text. The Desk shows it for `failed`. |
| `pr` | Optional pull request number or URL. |

If the command exits non-zero, times out, prints invalid JSON or prints another `state`, the draft shows **State unknown** with the error. The Desk never guesses a state. It shows `merged` as **Live** once the capability is in the local agent presence. Installing a merged capability is a separate step.

`scripts/desk-capability-status.ts <owner/repo#node>` is the shipped status command for Ranger. It reads `ranger journal --node <id> --repo <repo>` and maps the node's newest worker: no worker is `filed`; a claimed or running worker is `building`; a worker with an open pull request or waiting at the merge desk is `in-review`; a worker that succeeded in the close phase is `merged`; a failed, parked or released worker is `failed` with the journal's outcome as the reason. The adapter never reads `merged` from outcome text. It exits 1 with a message when the journal shows a status it cannot map. Set `RANGER_BIN` when `ranger` is not on the daemon's PATH.

A routine refused for a missing capability stays a draft. The Desk does not install it, and a gate, research, targeted or federated step is never offered for building.

### Worker status command

<!-- glossary-ignore: node -->
<!-- glossary-ignore: owner -->
<!-- glossary-ignore: agent -->

`workers.status` uses the same shape and runs with `workers.timeoutSeconds`. It may also print `generation`, so a conversation can name the exact worker to stop, and `result`, `url` and `prUrl` for the node and the pull request. `scripts/desk-worker-status.ts <owner/repo#node>` is the shipped command: it reads the same Ranger journal entry and prints `{ "state": "in-review", "pr": 3200, "generation": 4 }`. Its states are the ones the conversation tools read (`filed`, `building`, `in-review`, `merged`, `failed` from the journal, which the Desk shows as `prepared`, `running`, `review`, `merged` and `failed`). Without `workers.status`, the Desk falls back to `routines.capabilityBuild.status`, which carries no generation, so a stop reports that no generation is recorded instead of guessing one.

## Capability installation commands

With `capabilityBuild.bundle`, `install`, `uninstall`, and `status` configured, a merged build shows **Merged, install?**. Choosing **Install** opens a confirmation. Confirming runs the configured `install` argument array, replacing `{bundle}` in each argument with `capabilityBuild.bundle`. The command receives no shell expansion or stdin. It runs with `routines.timeoutSeconds`.

<!-- glossary-ignore: agent -->
The installer must install or upgrade the bundle and reload its agents before exiting 0. An Arc wrapper can choose `arc install <repository>` for the first installation and `arc upgrade <bundle>` afterwards. If the bundle's postinstall reloads Cortex's agents, the wrapper needs no extra reload. Otherwise, it must call `cortex agents reload`. The configured `uninstall` command must remove the bundle and reload its agents.

A nonzero exit shows **install failed: <reason>**, using the last nonempty line of stderr or stdout, and keeps **Install** available. Each confirmation has a durable request ID. Repeating that request returns its recorded result. A new confirmation after a failed exit creates a new attempt. If a command throws or times out, its outcome remains uncertain and the Desk refuses another install until the bundle is checked. Refreshing or restarting Cortex never resends an uncertain command.

Unconfirmed bundle commands appear under Routines, including after their draft is discarded or the stack's install configuration changes. Choose **Check bundle**, then check that the command has stopped. Choose **Confirm installed** if the bundle is installed and its definitions have reloaded, or **Confirm absent** if the bundle is absent. This records the checked outcome without executing either command. A command interrupted by a Cortex restart can be checked after the configured command timeout. A confirmation from an older command state is refused.

Confirming absent retires all successful installation receipts for the bundle and removes their **Done for you** entries. An uncertain install attempt remains recorded as failed. Eligible merged drafts offer **Install** again when their configuration matches. Confirming installed restores a promoted installation's **Done for you** entry. **Undo** requires the installation's original routine configuration, including its uninstall command. If that configuration changes or is removed, the Desk refuses Undo until the original configuration is restored. Local presence still determines when a capability becomes **Live**.

An installation covers the currently merged builds across drafts for the configured bundle. Commands for the same bundle cannot overlap. A successful command shows **Installed, waiting for local presence**. Each capability becomes **Live** when it appears in fresh online local presence. After 90 seconds without presence, the draft shows **installed, not in presence yet** and keeps checking. Installing the routine itself remains a separate confirmation.

**Install merged capabilities** is an ordinary promotable Desk action (`capability.install`). With **Handle it yourself** enabled, the Desk checks merged drafts every 30 seconds and installs without another confirmation. Each attempt appears in **Done for you**. Successful attempts offer **Undo**, which runs the configured `uninstall` command for the whole bundle, including capabilities shared by other drafts. Undo remains available after discarding or installing the routine draft. **Stop doing this on your own** restores ask-first behavior. Failed attempts remain visible and require a new manual confirmation.

## Source output

A source exits 0 and prints an object with optional `events` and `items` arrays. An empty source can print `{}`. Unknown object fields are ignored. `items` accepts mail and todo entries, told apart by `kind`. Source adapters do not declare UI actions in their output: Cortex adds actions from the item kind and configured commands.

```json
{
  "events": [
    {
      "id": "planning-2026-11-02",
      "start": "2026-11-02T09:00:00+01:00",
      "end": "2026-11-02T09:30:00+01:00",
      "title": "Planning",
      "url": "https://meet.example.org/planning"
    }
  ],
  "items": [
    {
      "kind": "mail",
      "id": "budget@example.org",
      "from": { "name": "Ada", "address": "ada@example.org" },
      "subject": "Budget draft",
      "receivedAt": "2026-11-02T08:30:00+01:00",
      "unread": true,
      "firstParagraph": "Could you review the draft today?",
      "account": "work"
    }
  ]
}
```

Event fields:

| Field | Required | Value |
|---|---|---|
| `id` | yes | Nonempty string, stable across reads. Keep it unique within the source. Recurring instances need distinct ids. |
| `start` | yes | Date and time string. Use ISO 8601 with a timezone. |
| `title` | yes | Nonempty string. |
| `calendar` | no | Nonempty calendar name, at most 200 characters. Settings scope visibility and colour by source id and this name. Without it, the source is treated as one calendar. |
| `end` | no | Date and time string, in the same format as `start`. |
| `allDay` | no | Boolean. |
| `location` | no | String. |
| `online` | no | Boolean. An online event with a URL offers a Join action. |
| `url` | no | Link beginning with `http:`, `https:`, or `message:`. |
| `organizer` | no | Object with `address` and optional `name`. Addresses are compared without regard to case. |
| `attendees` | no | Array of objects with `address` and optional `name`, at most 500 kept. With `organizer`, these are the people the `mail.link-meeting` auto-link checks a sender against. An entry whose address does not parse is dropped and the event is kept, but the meeting still counts as having an attendee list, so an organizer or attendee list the Desk cannot read, including an `attendees` value that is not an array, refuses every sender. |

Mail fields:

| Field | Required | Value |
|---|---|---|
| `kind` | yes | The literal `mail`. |
| `id` | yes | Nonempty string. Use the Message-ID when available. Mail ids must distinguish messages across sources and accounts. |
| `from.address` | yes | String of at least 3 characters. Use the sender's address. |
| `from.name` | no | String. |
| `subject` | yes | String. An empty subject is accepted. |
| `receivedAt` | yes | Date and time string. Use ISO 8601 with a timezone. |
| `unread` | yes | Boolean. Only unread mail appears as ranked mail items. |
| `firstParagraph` | no | String for the item's preview and classifier. |
| `dueAt` | no | Due date the mail carries, such as a flag's due date: `YYYY-MM-DD` or a date and time with a timezone. It wins over a deadline the classifier reads. An invalid value drops only the date, not the mail. |
| `url` | no | Link beginning with `http:`, `https:`, or `message:`. |
| `account` | no | Account name understood by the mail action commands. Required to trash or draft a reply. |

Todo fields:

| Field | Required | Value |
|---|---|---|
| `kind` | yes | The literal `todo`. |
| `id` | yes | String of 1 to 512 characters, stable across reads and unique within the source. |
| `title` | yes | String of 1 to 500 characters. |
| `url` | no | Link beginning with `http:`, `https:`, or `message:`. |
| `note` | no | String of at most 4000 characters. |
| `dueDate` | no | Date as `YYYY-MM-DD`. |
| `createdAt` | no | Date and time string. Use ISO 8601 with a timezone. |

Cortex keeps each todo as a Balance row with the id `ext:<source id>:<todo id>`, under a group in the source's `area` (see [Sources](configuration.md)). Each time the command exits 0, the todos it prints are the source's complete list of open todos. The row takes the todo's title, note and due date from every reading, overwriting a local edit to those fields; its weight, effort and place in the outline stay. A todo missing from a successful reading is removed from Balance without recording a completion; the row and any subtasks under it also leave the confirmed day and the My day draft. A row marked done in Balance that the next reading still lists is open again. A reading that fails, times out, prints output the Desk cannot read, or has a todo entry the validator drops removes and reopens nothing. A source that has never printed a todo gets no group. A source that cannot list every open todo must exit non-zero. A source that prints todos without an `area`, or with an `area` the Desk does not configure, writes no rows and is reported as misconfigured.

A source whose entry sets `complete` (see [Sources](configuration.md)) is told when one of its rows is done in Balance, by any path: My day, the outline, or a task handoff. Cortex runs the `complete` argument array directly, without a shell, and writes one JSON object to its stdin: `{ "action": "check", "source": "<source id>", "id": "<todo id>", "requestId": "<uuid>" }` (`SourceCheckRequestSchema`). Exit 0 means the todo is checked off at the source; Cortex does not run the command again for that completion. Any other exit, or a run longer than the source's `timeoutSeconds`, keeps the row done and reports the source as failing with the command's first non-empty stderr line. Cortex runs the command again with the same `requestId` after each later successful reading of the source, so the command must treat a repeated `requestId` as the same request. While that check is pending, a reading that still lists the todo does not reopen the row. After three failed runs, the next reading that lists the todo reopens the row and the failure stays reported until the row is completed again or leaves Balance. Completing the row again starts a new request with a new `requestId`. Reopening a row by hand drops its pending check. Pending checks are kept in the Desk database and survive a restart. A source without `complete` runs nothing; its done row stays done until the next successful reading.

The date validator accepts strings that JavaScript's `Date.parse` can read. ISO 8601 with an explicit timezone avoids host-dependent interpretation. The link validator checks the scheme prefix.

The validator drops invalid entries and keeps valid siblings. Diagnostics name the array index and field, such as `events[0].start` or `items[0].unread`. A non-array `events` or `items` value produces an array-level diagnostic. Invalid JSON or a non-object result fails the source read and preserves its previous reading.

The command-line checker uses the same validator:

```sh
cortex desk check-source docs/desk/examples/source-calendar.json
cortex desk check-source docs/desk/examples/source-mail.json
cortex desk check-source docs/desk/examples/source-broken.json
cat docs/desk/examples/source-mail.json | cortex desk check-source
```

The Cortex SDK export `@the-metafactory/cortex/desk-sdk` carries the zod schemas and types these commands are checked with (`SourceOutputSchema`, `SourceMailSchema`, `SourceTodoSchema`, `SourceCheckRequestSchema`, `WriterAnswer`, `ParserAnswerSchema` and the rest).

Valid output exits 0 with the number of accepted events and mail items. Invalid output exits 1 and names the problems on stderr. The broken example names `events[0].start` and `items[0].unread`. A file argument of `-`, or no argument, reads stdin.

### Invitation calendar reads

When an open invitation extends beyond a calendar reader’s routine coverage, Desk can invoke that command with `DESK_CALENDAR_FROM` and `DESK_CALENDAR_TO`. Both are UTC timestamps from `Date.toISOString()`. Return events overlapping the half-open interval, including events that started earlier. Report actual coverage in `calendarCoverage`, even if wider. Readers that ignore these variables continue to work within their reported coverage.

The card needs complete, fresh coverage for the same calendar IDs and names, with the principal’s current calendar preferences applied. A stale routine reading can identify the reader while it refreshes. Only fresh evidence can establish availability. Failed or incomplete readings leave availability unknown unless the card can show an overlap.

Desk requests spans of up to seven days. Each Cortex runtime shares repeated requests by reader and interval for the reader’s refresh period from completion. It retains at most 32 requests, runs four at once and queues eight. The first card waits up to 250 ms. Other cards share that deadline and can use later results on the next poll. When the queue fills, the next poll starts at the first deferred interval. Each command gets up to ten seconds within its configured timeout. These reads stay out of routine snapshots, history, Day, Week and invitation replies.

## Parsers and writers

A parser interprets command-bar text before the person confirms a card. Its stdin is:

```json
{
  "text": "remind me to stretch in 10 minutes",
  "now": "2026-11-02T09:00:00Z",
  "timeZone": "Europe/Zurich",
  "kinds": ["reminder", "note"],
  "maps": [{ "ref": "example/project#1", "label": "Project" }]
}
```

Every request also carries `messages`, an array of two chat messages Cortex has written: `{ "role": "system", "content": … }` with the parser's system text, then `{ "role": "user", "content": … }` with the prompt built from the request. A `balance-parent` request carries the parent prompt as its user message. A parser command sends them to its provider as they are and needs no prompt of its own. The field is additive, so a parser that ignores it keeps working.

It exits 0 and prints `{ "kind": "reminder", "fields": { "text": "Stretch", "due": "2026-11-02T09:10:00Z" } }`, or `{ "kind": "none", "reason": "A plain explanation" }`. It can choose only a kind listed in `kinds`, and a task map listed in `maps`. An invalid answer, timeout, or command failure falls back to the built-in parser.

`kinds` includes `conversation` when the stack has conversations set up. A parser answers `{ "kind": "conversation" }` for a question or a request to think, discuss, brainstorm, decide or explore that is not something to save or schedule; Cortex ignores any `fields` and carries the typed text unchanged. When the stack has conversations, a `none` answer (or no rules match) also becomes a conversation proposal instead of a refusal, and every other card offers "Talk it over with (the assistant's name) instead". Confirming either posts `{ startId, text, area? }` to `POST /api/conversations/asks`, which creates one conversation per `startId` and sends the text as its first message; a retry with the same `startId` opens the same conversation. When no model lane serves the effective policy, it answers HTTP 503 with the refusal the first turn would give ("No conversation model is configured. Nothing was sent.", or the local variant) and creates nothing; `POST /api/conversations/starts` refuses the same way. No writer runs for this kind. Without conversations, such a request is refused with HTTP 422 and the text stays in the command bar.

### Routed parsers

Optional `ask.routing.permitted` enables the version 1 routed result contract. It lists `codex` and `pi`, with no duplicates. An empty list permits none. Claude is not a Desk parser provider. Remove `claude` from existing Desk routing permissions and the adapter's configured providers before upgrading. The configured parser command must support this contract, such as `desk-parse --routing-config /path/to/routing.json` from cortex-desk-adapters. Provider commands, models, Ranger configuration, and timeouts belong in that adapter's configuration.

`POST /api/desk/ask` accepts optional `area` and `routing.permitted` restrictions alongside `text`. The browser sends the selected area for text and voice requests. Before invocation, Cortex intersects configured permissions with request restrictions and the selected area's policy. A local area permits only `pi`; the principal must configure that adapter with a local endpoint. Unknown areas and malformed restrictions are rejected before parsing. A local request on a legacy parser is refused. With All selected, no area restriction applies.

Parser stdin adds `routing: { permitted: [...] }`. The adapter intersects these permissions with its own configuration and delegates selection to Ranger. Cortex does not implement quota thresholds or select providers.

The parser result adds `routing`, with `version: 1`, `kind: selected`, `provider`, `reason`, `attempted`, `candidates`, `fallbackReasons`, and `capabilityExclusions`. `reason` is `most-headroom` or `pi-fallback`. Candidates retain Ranger's three-provider eligibility evidence, including the excluded Claude candidate. Removing Claude from the configured providers does not remove its candidate entry. Ranger reports `not-configured` when its `selection.substrates` excludes Claude, or `not-permitted` when the request excludes it. Only Codex and Pi can be selected or attempted. Every attempt must be permitted by the request, including attempts reported in unavailable results. A dispatch-time quota failure appears in `fallbackReasons` as `{ provider, reason: "quota-exhausted" }` for an attempted provider. The validated metadata reaches `proposal.routing`, and the card displays the selected provider and reasons.

An unavailable result has `kind: none` and `routing.kind: unavailable`, with a reason and the same evidence arrays. Cortex returns HTTP 503 with a plain explanation and routing diagnostics. Invalid or missing routed output also returns HTTP 503 and never falls back to rules. Proposal fields and task-map membership are validated independently. Routed proposals always require confirmation, including captures with an existing automatic-capture grant.

Without `ask.routing`, legacy parser output and rules fallback remain supported. Output that includes routing metadata is validated even in legacy mode.

The [contract fixtures](../../src/surface/mc/__tests__/__fixtures__/desk-parser-contract.json) capture actual parser and Ranger CLI output, with both configured for Codex and Pi only. They record the source revisions and cover eligible Codex, exhausted Codex, dispatch-time quota fallback, and no permitted alternative. The Desk handler tests replay these results through the browser request helper and check that parsing creates nothing.

To regenerate the fixtures, pass source checkouts with their dependencies installed:

```sh
bun scripts/probe-desk-parser-contract.ts \
	--adapter /path/to/cortex-desk-adapters \
	--ranger /path/to/ranger > /tmp/desk-parser-contract.json
```

The probe requires unchanged tracked source files. It uses temporary configuration, a temporary Ranger journal with controlled usage readings, and fake provider commands. It checks the candidate evidence of all three providers in every scenario, tools-disabled flags, attempt order, and unchanged prompts across fallback. It removes its temporary state when finished. Compare the output with the fixtures before replacing them.

The probe runs `bin/desk-parse.ts` and `src/cli.ts` from the checkouts you pass, never the commands installed on this machine, and it contacts no model and changes no live configuration. A passing run is evidence about those two revisions, not about installed versions of either command.

A writer runs only after confirmation. Its stdin contains `kind`, `fields`, and `requestId`:

```json
{
  "kind": "reminder",
  "fields": { "text": "Stretch", "due": "2026-11-02T09:10:00Z" },
  "requestId": "desk-request-0001"
}
```

Fields depend on the kind. Required text values are trimmed and nonempty.

| Kind | Required fields | Optional fields |
|---|---|---|
| `reminder` | `text` (at most 300 characters), `due` (date and time) | none |
| `note` | `text` (at most 1000 characters) | none |
| `task` | `title` and `map` (each at most 200 characters) | `details` (at most 4000 characters) |
| `goal` | `wording` (at most 300 characters) | none |
| `calendar` | `title` (at most 200 characters), `start` (date and time) | `end` (date and time), `allDay` (boolean), `location` (at most 200 characters), `notes` (at most 2000 characters) |

`requestId` contains 8 to 64 letters, digits, underscores, or hyphens. Retries of one confirmed card reuse it. Writers must avoid creating a second object when a request id has already succeeded.

A successful writer exits 0 and prints `{ "id": "created-id", "url": "https://example.org/item", "message": "Created the reminder." }`. `id` is required and nonempty. `url` is optional and starts with `http:` or `https:`. `message` is optional and at most 300 characters. On refusal or failure, exit nonzero with a plain explanation on the last stderr line. On a timeout or unreadable success answer, the Desk warns that the object may already exist.

Notes and reminders without a writer are stored on the Desk. Configuring a writer replaces that local creation, so the destination tool becomes responsible for displaying or notifying about the object.

## Mail classifiers

A classifier command receives:

```json
{
  "mail": {
    "id": "budget@example.org",
    "from": { "name": "Ada", "address": "ada@example.org" },
    "subject": "Budget draft",
    "firstParagraph": "Could you review this?",
    "receivedAt": "2026-11-02T08:30:00Z",
    "account": "work"
  },
  "meetings": [{ "key": "cal:calendar:planning", "title": "Planning", "start": "2026-11-03T09:00:00Z" }],
  "vips": ["ada@example.org"],
  "unimportant": ["@news.example.org"],
  "corrections": [{ "kind": "mail", "source": "work-mail", "mode": "always", "label": "Work mail" }]
}
```

`meetings` contains timed meetings in the next 14 days. `corrections` contains at most 10 recorded mail-ranking corrections. Mail and event text is untrusted data. A configured API key is passed in `DESK_CLASSIFIER_KEY`, not in argv.

The request also includes `messages`, an array of `{ "role": "system" | "user", "content": "..." }` objects built by Cortex, identical to the endpoint classifier's chat input. This field is additive; the existing request fields remain available. The `system` entry contains Cortex's classification prompt and categories; the `user` entry contains the classification input as JSON. A research command uses `messages` unchanged and may add instructions only for its own tools. It must not replace Cortex's triage prompt or redefine its categories or sender rules. <!-- glossary-ignore: user -->

Cortex saves mail from an unimportant sender as `bulk` before calling either classifier form. It matches an address or a domain written as `@domain`, case-insensitively. A sender who is also a VIP still goes to the classifier.

The command exits 0 and prints one object:

```json
{
  "category": "reply",
  "reason": "Ada asks for your review.",
  "summary": "Review the budget before the planning meeting.",
  "suggestedAction": "reply",
  "evidence": [{ "kind": "mail", "ref": "budget@example.org", "title": "Budget draft" }]
}
```

`category` is required: `action`, `reply`, `meeting`, `fyi`, or `bulk`. `reason` is required, nonempty, and at most 200 characters. Optional `meetingKey` must be one of the supplied keys. Bulk classifications discard it. Optional `deadline` is the date the mail asks the person to act or answer by, as `YYYY-MM-DD` or a date and time with its offset; relative dates are resolved from `receivedAt`. A deadline that does not parse, or lies more than a day before `receivedAt` or more than a year after it, is dropped and the rest of the answer kept. Optional command-only details are `summary` (at most 600 characters), `suggestedAction` (`reply`, `archive`, `link-meeting`, `task`, or `none`), and `evidence` (at most 5 entries). Each evidence entry has `kind` (`mail`, `event`, or `note`), nonempty `ref` (at most 300 characters), and nonempty `title` (at most 200 characters).

The endpoint form of the classifier uses OpenAI-compatible chat completions and reads the base category, reason, meeting key, and deadline. Command-only details are validated for command classifiers. Invalid output or nonzero exit leaves fixed-rule ranking in use and schedules a later retry.

## Mail actions

A trash command receives `{ "action": "trash", "account": "work", "messageId": "budget@example.org" }`. It must move that one message to Trash. Exit 0 means success. Cortex then hides the item locally. Nonzero exit shows the last stderr line and leaves the item listed.

A draft command receives:

```json
{
  "action": "draft",
  "account": "work",
  "messageId": "budget@example.org",
  "to": "ada@example.org",
  "subject": "Re: Budget draft",
  "body": "I will review it this afternoon."
}
```

The recipient and subject come from the cached source reading. The person writes `body`, which must be nonempty and at most 20000 characters. Exit 0 means the reply was saved in Drafts. The command must never send it. Nonzero exit reports the last stderr line. The original item stays on the Desk after a draft.

Both commands require `account` on the source mail item. Their stdout is not a structured result contract. On a timeout, Cortex warns that the operation may have completed. A command should independently validate the account, message id, and operation before changing anything.

### Mail detail

<!-- glossary-ignore: message -->

Desk API 2.21.0 reads mail details on demand with `POST /api/desk/mail/detail` and JSON `{"key":"mail:reply@example.org"}`. The key must identify a mail card or round entry in the latest Desk view from a current, configured source. Cortex checks the stack principal and accepts a direct loopback connection. A client cannot provide an account, a Message-ID or a list of history keys. Responses are non-cacheable. An expired source reading returns `unknown` at admission. A reply already being read still requires the card and its identity to remain visible.

Set `mc.desk.mail.actions.detail` to the argv of a reader that supports the SDK 1.26.0 `MailDetailCommandRequestSchema` and `MailDetailCommandResultSchema`. The command reads one JSON request from stdin. It must independently scope the lookup to the exact account and bare Message-ID. Its stdout is one result on exit 0.

```json
{"action":"detail","account":"work","messageId":"reply@example.org"}
```

```json
{
  "status": "found",
  "account": "work",
  "messageId": "reply@example.org",
  "place": "inbox",
  "from": "sender@example.org",
  "receivedAt": "2026-12-15T09:00:00Z",
  "text": "Thank you.\n\nThe second section needs a measured estimate.",
  "quoted": "> Can you review the second section?",
  "truncated": false,
  "references": ["previous@example.org"]
}
```

Use bare addresses in `from` and in optional `to`. For Sent, include the actual recipients in `to` and use the sent timestamp for `receivedAt`. For inbox and archive, use the timestamp used by the source listing. Return references from the mail's reply headers, oldest first, with the direct parent last when known. Do not infer references from the subject. Search the configured account's Inbox, Archive and Sent independently of the recent listing. Keep line breaks in current text. Return `quoted` only when the split is clear. Keep uncertain text inline. Each field can hold up to 262,144 characters and `truncated` is required when text was shortened.

If the reader cannot establish the exact identity, return `status: "unknown"` with the requested account and Message-ID. Use `"missing"` when the scoped search completed and the mail is absent, and `"failed"` when the search could not complete. These outcomes carry no message fields. The separate `history` command remains a status check and cannot answer detail requests.

The HTTP result returns `status: "found"`, `current`, `prior` and `historyLimited`. Cortex follows at most four explicit, distinct references and accepts older messages from the same account. A prior message must be dated before the current reply. A prior incoming message must have the same sender. A Sent message must include the current sender in its recipients. A mismatch is withheld with a typed status. `historyLimited` indicates more references than the four-read limit. The request has a shared 12-second command deadline and accepts up to eight million bytes of cumulative command output. The feature does not poll, persist, log or send detail text to models.

## Transports

With `interruptions.transport: command`, the transport receives:

```json
{
  "key": "meeting:cal:calendar:planning@1793606400000",
  "title": "Planning starts at 09:00.",
  "why": "It starts in 10 minutes.",
  "action": { "label": "Join", "url": "https://meet.example.org/planning" },
  "reason": { "code": "meeting.soon" }
}
```

`key`, `title`, and `why` are strings. `reason` is the interruption reason: a `code` from [How the Desk interrupts](README.md#how-the-desk-interrupts), with `target` for a VIP and `eventKey` for a meeting, so a command can phrase it itself. `held` (`eventKey`, `title`, `until` in milliseconds) is present when the item waited for a meeting to end; `why` then ends with a sentence saying so. `action` is optional. Cortex includes an action only when its URL is a valid HTTP or HTTPS URL without whitespace or angle brackets. The command exits 0 after accepting the notification. Its stdout is ignored. Nonzero exit or timeout becomes a failed delivery shown on the Desk. Cortex records delivery per item, so a transport must not rely on automatic retries.

For example, the `desk-ntfy` adapter in cortex-desk-adapters posts this notification to an ntfy topic:

```yaml
mc:
  desk:
    interruptions:
      transport: command
      command: [/opt/cortex-desk-adapters/bin/desk-ntfy.ts, --server, https://ntfy.example.org, --topic, private-desk]
      timeoutSeconds: 10
```

The ntfy endpoint receives the notification text and optional action link. Use a topic and server appropriate for the information being sent.

## Goal checks

A `goals.check.<goal>.command` receives its configured argv and environment, without JSON stdin. Exit 0 reports that the check ran. Nonzero exit displays its last stderr or stdout line. The command publishes the resulting goal reading to Vigil through its own mechanism; stdout is not parsed as a source reading. The Desk waits up to five minutes for a newer Vigil reading before allowing another check.

`goals.somaBin` is the Soma executable. Cortex invokes `goal list` to read statuses and `goal set-status <goal> paused` to pause an active goal. These are Soma CLI contracts rather than replaceable JSON commands.

## Rules an adapter applies for Cortex

Two rules are part of the Desk SDK contract. An adapter applies them on Cortex's behalf, and `@the-metafactory/cortex/desk-sdk` exports the reference rule or the vectors for each, with `runDeskRuleVectors` to check an adapter's own implementation against them.

- **Whether an invitation is open** (`invitationOpen(invitation, answeredSequence, now)`). An invitation is open when it is not answered at the same or a newer SEQUENCE and is not over. It is over at its end, or at its start when it has no end. A recurring invitation is never over.
- **Which mails reply to a sent mail** (`repliesTo`). A candidate is a reply when it names the sent mail's id in In-Reply-To or References, has a different id, and comes from a different address. A sent mail has at most 10 replies, oldest first.

A sent mail's `text` is its body before the first quote, attribution, forwarded header or signature line. The patterns that find those lines stay with the adapter.
