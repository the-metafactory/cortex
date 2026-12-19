# Desk configuration reference

The Desk configuration lives under `mc.desk` in a stack's YAML file. Mission Control must have `mc.enabled: true`. Omitting `mc.desk` uses the defaults below. The schema is [`src/common/types/config.ts`](../../src/common/types/config.ts).

You can also put Desk settings in `desk.yaml` beside the main Cortex configuration file, in either a single-file or directory layout. Set its permissions to `600`. Put the Desk fields directly at the root, without an `mc:` or `desk:` wrapper. This optional file overrides matching `mc.desk` fields after the normal configuration layers. Nested objects merge, while arrays replace the previous array. Omitted fields keep their existing values. Restart Cortex after editing this file.

Command values are argument arrays, such as `[/usr/local/bin/bun, /opt/adapters/calendar.ts]`. Cortex runs them without a shell. Shell variables, pipes, and `~` in source arguments are not expanded. Absolute paths work regardless of the daemon's working directory.

## General settings

### Preparing updates for Day

Set `mc.desk.preparation` to reuse the Desk’s existing background interruption checks. This example uses the stack’s local clock.

```yaml
preparation:
  overnight: "02:00"
  preWake: "06:30"
  phases: ["12:00", "17:30"]
  appointmentMinutes: 15
```

Only `preWake` is required. It records the morning snapshot. The other settings request an overnight snapshot, up to twelve phase checks and a check 1 to 180 minutes before each meeting. Each runs once on the first scheduled tick within the configured interruption interval. A missed check stays absent. No schedule runs when the interruption transport is disabled.

Calendar comparisons require coverage through the end of the local day and any meeting being prepared just after midnight. A separate baseline records the first complete, started plan observed on a scheduled background tick. The baseline includes only confirmed task IDs. A proposed or incomplete plan leaves the task baseline unavailable, even when the calendar is complete.

Preparation uses no model, paid service or additional source read. It compares observed meeting and reminder times and reports which current items are held. It makes no inference or recommendation. If the morning snapshot is absent or incomplete, Day still serves the ordinary Desk view. Opening Day only reads the result.

Cortex stores event and held-item identifiers as digests, plus task IDs, timing and status. It reads titles only from the current view. Stored rows expire after seven days and are pruned at startup and every 30 seconds while running.

### Serving an external UI

Set `mc.ui.dir` in the stack configuration to serve an external UI in place of the bundled Desk:

```yaml
mc:
  enabled: true
  ui:
    dir: /opt/example-ui/dist
```

<!-- glossary-ignore: path -->
The directory must be an absolute path or start with `~/`, which expands to the home directory. It must exist and contain an `index.html` file. `cortex config validate` and Mission Control startup reject an invalid directory with an error naming `mc.ui.dir`; there is no fallback to the Desk.

Mission Control serves `/` and `/index.html` from this directory with the Desk's Content-Security-Policy. Static assets must be directly inside the directory and have a `js`, `css`, `svg`, `png`, `jpg`, `jpeg`, `gif`, `webp`, `ico`, `map`, `woff` or `woff2` extension. Nested asset paths and client-side route fallbacks are not supported. Files whose resolved paths escape the configured directory, including symlinks pointing outside it, return 404.

The Mission Control views stay reachable at `/mc/` and `/mc/<asset>` while this directory owns `/`. Omit `mc.ui.dir` to serve the bundled Desk at `/mc/`: `/` then redirects to `/mc/` and keeps the query string, so `/?mode=desk` lands on `/mc/?mode=desk`.

<!-- glossary-ignore: host -->
`/api/*`, `/ws`, `/health` and Cortex's `/wake/` assets keep their existing behavior. The UI uses the same origin and the existing Host, Origin and identity checks.

### Desk settings

| Key | Default | Value and meaning |
|---|---|---|
| `enabled` | `true` | Enables the Desk API and view. |
| `displayName` | `""` | Name used in the greeting. |
| `assistantName` | `Assistant` | The name the Desk shows for the assistant, a display label not tied to a configured agent: 1 to 60 characters on one line. `GET /api/desk` returns it as `assistantName`; the text the Desk composes, its model prompts and the bundled Desk use it. |
| `topN` | `5` | Integer from 1 to 10. Number of ranked items shown before the rest fold away. |
| `ranger.url` (`rangerUrl`) | `""` | Optional Ranger API base URL. Adds running agents, blocked or failed tasks, approvals and grillings. Empty means no Ranger readings or items; Ranger actions also need this URL. |
| `ranger.bin` (`rangerCli.bin`) | `""` | Optional Ranger CLI executable. Adds Ranger actions and Studio thinking. Empty leaves Ranger items readable when the URL is set, but disables Ranger actions and Studio thinking. |
| `ranger.config` | `""` | Optional Ranger config path passed to its CLI. |
| `soma.bin` (`somaBin`) | `""` | Optional Soma executable. Adds work-graph rulings and conversation graph writers. Empty disables those writes. Soma goal status reads and pausing use the separate optional `goals.somaBin` below. |
| `areas` | `[]` | Area definitions described below. |
| `sources` | `[]` | Calendar and mail commands described below. |
| `studio` | absent | Optional Studio directory settings. |
| `conversations` | absent | Model lanes and pi settings for conversations, described below. |

`ranger.bin`, `ranger.config`, and `soma.bin` accept a leading `~`. Rulings on Ranger items need both Ranger actions and `soma.bin`. Vigil escalation rulings use Soma directly for an open typed graph node.

<!-- glossary-ignore: body -->
When the ruling explainer declines a question or its answer fails the grounding checks, the card keeps the original question for manual review. While that decision stays listed, the Desk rechecks the issue body on the first poll after two minutes. It asks the model again only if the body or decision context changes. The Desk keeps a hash of the rejected issue body in memory. Removing the decision from the listing or restarting the Desk clears that hash. A pending or rejected answer does not mark the explainer unavailable. Failures to read the issue or reach the model remain visible and eligible for retry.

Each `areas` entry has required nonempty `id` and `label` strings. Its optional fields are `color` (default `""`), `repos` and `goals` (string arrays, default `[]`), and `policy` (`local` or `cloud`, default `cloud`). Repository and goal lists associate Cortex items with an area. A source's `area` associates all its entries with that area. Studio uses the policy to choose where a thread may be processed.

`studio.dir` is a required nonempty directory path when Studio is configured. `studio.maxActive` defaults to 5 and accepts integers from 1 to 20. Optional `studio.yesFilter` contains 1 to 12 nonempty questions, each at most 200 characters after trimming. Without it, Studio asks "Is this mine to do?", "Does it fit my capacity?", and "What will I stop doing for it?" before a new commitment. See [Desk Studio: thread files](../desk-studio.md).

### Day-off order

Desk API 2.15 adds an optional `dayOff` field to `GET /api/desk`. Set `mc.desk.myDay.dayOff` to use it. This synthetic example uses Monday through Friday as working days, with an extra day off and one working Saturday.

```yaml
mc:
  desk:
    myDay:
      dayOff:
        workingDays: [1, 2, 3, 4, 5]
        overrides:
          "2030-01-01": "off"
          "2030-01-05": "work"
        areas:
          office: routine
          home: personal
        tasks:
          task-27: deadline
          task-42: urgent
          task-61: personal
```

Weekday numbers start at Sunday (0) and end at Saturday (6). A local date override wins. Workdays, closed days and stacks without this setting omit `dayOff`. The order lasts through the current Desk date only. Each read uses the stack's time zone.

Use the exact `areas[].id` from the Desk response, such as `office` for Balance's `area:office`. For individual tasks use the exact leaf ID from `myDay.outline`. Task labels override area labels. Areas accept `personal` and `routine`. Tasks also accept `urgent` and `deadline`. An urgent task takes priority immediately. A deadline needs both the explicit label and a due date today or earlier. An ordinary due date, a title or an old timestamp cannot establish urgency.

- `dayOff.primary` lists the manual selection first, then urgent items, deadlines, personal commitments and unclassified entries. Keep source warnings visible and preserve existing interruption delivery.
- `dayOff.setAside` lists routine work and stale prompts. Clients can reveal these entries in one step. Show all keeps both lists and any entries outside this projection. Neither operation writes a deferral.
- Match task entries by `id` and cards by `key` within their respective kinds. Each entry supplies a `reason`. A task with `inPlan: false` is for inspection. The read can show an urgent task, a current deadline, a personal commitment scheduled today or due routine work outside office hours or the plan cap. The saved plan and available actions stay unchanged.
- A Ranger decision or grilling can move aside only when its source supplies an `approvalVersion` of 64 lowercase hexadecimal digits and a matching `staleForVersion`. Available prompts stay in the primary list when the evidence is missing or has changed, a reference repeats or Ranger reports a refresh error. If the HTTP request fails, the snapshot can omit Ranger prompts entirely. The `sources` entry for Ranger then reports `ok: false`. Show the source warning even when no prompts appear.

Check a local build with `bun run test src/surface/mc/desk/__tests__/day-off.test.ts`. The fixture requests the Desk over loopback with an in-memory database and a synthetic source.

### Optional built-ins: Ranger and Soma

Ranger and Soma are built-in integrations that a stack can leave out. The table uses YAML keys; names in parentheses are their programmatic `DeskOptions` fields. `rangerCli` holds `bin` and the optional `config` path. Do not put `rangerUrl`, `rangerCli` or the top-level `somaBin` in YAML.

Ranger supplies its items, actions and the queue for Studio thinking. Soma supplies graph rulings and graph writers; `goals.somaBin` adds Soma goal status reads and pausing. Goal readings themselves come through Vigil, and goal checks use `goals.check` commands. Leaving out Soma does not disable either independently configured facility.

With `ranger.url`, `ranger.bin`, `soma.bin` and `goals.somaBin` unset, the Desk still loads and adds no items from Ranger or Soma. Configured sources, local notes and reminders, Studio files and independent Vigil readings remain available. If no source or Vigil reading is enabled, there are no integration items, and the briefing says: "The Desk cannot see anything yet: no source is connected."

The missing integrations refuse requests with these exact messages, pinned alongside the compose regression in [`desk-optional-builtins.test.ts`](../../src/surface/mc/__tests__/desk-optional-builtins.test.ts):

| Request or availability | Refusal |
|---|---|
| Ranger action | "Ranger actions are not set up on this stack." |
| Work-graph ruling | "Rulings are not set up on this stack." |
| Vigil escalation card without Soma | "Soma rulings are not set up on this stack. Answer on the issue." |
| Studio thinking | "Thinking needs Ranger configured on this stack." |
| Pause a goal | "Pausing goals is not set up on this stack." |
| Run an unconfigured goal check | "No check is set up for this goal." |
| Create a graph node from a conversation | "Soma is not set up on this stack. Nothing was created." |

## Sources

Each entry in `sources` has these fields:

| Key | Default | Value and meaning |
|---|---|---|
| `id` | required | Nonempty, stable name for this source. Use a different id for each source. |
| `command` | required | Nonempty argument array. Every argument is a nonempty string. |
| `area` | absent | Area id attached to every entry from this source. A source that prints `todo` items needs it: its todos become Balance rows in this area. |
| `group` | `From <id>` | Title of the Balance group that holds this source's todo rows, such as `From Tana`. |
| `availability` | absent | Optional metadata command for deadline evidence in this mail source. See [Evidence checks](#evidence-checks). |
| `complete` | absent | Nonempty argument array run when one of this source's todo rows is done in Balance, such as `["/path/desk-tana-todo-check"]`. See [Source output](commands.md#source-output). |
| `everySeconds` | `300` | Integer from 30 to 86400. Minimum interval between reads. |
| `timeoutSeconds` | `30` | Integer from 1 to 300. Timeout for `command` and for `complete`. |

The first Desk request waits for the first read. Later requests use the cached reading while an expired source refreshes. A failed command keeps the previous entries and reports the error. Invalid entries are dropped individually, with a field path in the system line. See [Source output](commands.md#source-output).

## Command bar

| Key under `ask` | Default | Value and meaning |
|---|---|---|
| `parser` | `[]` | Argument array for an optional text parser. Empty uses the built-in rules. |
| `timeoutSeconds` | `30` | Integer from 1 to 120. Timeout for the parser and writers. |
| `routing` | absent | Optional `{ permitted: [claude, codex, pi] }`. Enables required version 1 routing metadata. Request and area restrictions narrow this list before selection. |
| `writers` | `{}` | Optional commands keyed by `calendar`, `task`, `goal`, `note`, or `reminder`. Each is a nonempty argument array, or `{ command, owner }` where `command` is that array and `owner` names the system the writer saves to, in lowercase letters, digits and dashes. A conversation with the assistant adds notes only when the `note` writer declares an owner, and the writer serves the conversation catalog's single note type whichever owner is named. |
| `writerLabels` | `{}` | Words the note writer shows. `note` takes `objects`, `noun` and `fallback`, all nonempty, for example `{ objects: "Obsidian notes", noun: "Obsidian notes", fallback: "the Obsidian inbox" }`. Without it the Desk says "notes", "notes" and "the inbox", so a refusal reads "This stack adds notes only to the inbox." |
| `taskMaps` | `[]` | Allowed task destinations, each with `ref` and `label`. A ref has the form `owner/repo#123`. |

Notes and reminders stay in the Mission Control database when no writer is configured for their kind. A configured writer replaces that local storage. Calendar entries, tasks, and goal drafts need writers. Legacy parser failure falls back to the built-in rules. Routed parser failure returns an unavailable explanation. See [Parsers and writers](commands.md#parsers-and-writers).

## Interruptions

All keys below are under `interruptions`.

| Key | Default | Value and meaning |
|---|---|---|
| `transport` | `none` | `none`, `discord`, or `command`. Discord uses the stack's Discord adapter to notify its principal. |
| `command` | absent | Required nonempty argument array when transport is `command`. |
| `timeoutSeconds` | `10` at runtime | Integer from 1 to 120. Command transport timeout. |
| `meetingMinutes` | `10` | Integer from 0 to 120. Meetings starting within this window interrupt. Zero disables meeting interruptions. |
| `mail` | `true` | Allows fresh mail ranked for today to interrupt. |
| `reminders` | `true` | Allows due reminders to interrupt. |
| `maxAgeMinutes` | `60` | Integer from 1 to 1440. Maximum age of interrupting mail or reminders. |
| `everySeconds` | `60` | Integer from 15 to 3600. Background push interval. |
| `chime` | `true` | Plays a sound in the Desk tab for a new interrupting item. |
| `notifications` | `true` | Allows browser notifications after the person grants permission. |
| `holdDuringMeetings` | `true` | Holds mail and reminder interruptions while a busy or unknown meeting runs, and pushes them once it ends. |

These keys set the stack's defaults. A reason switched on the Desk overrides its default, except that `mail: false` keeps every mail reason off and `meetingMinutes: 0` keeps meeting interruptions off. See [How the Desk interrupts](README.md#how-the-desk-interrupts).

Browser notifications require a secure context such as HTTPS or localhost. Push delivery is recorded per item. A failed delivery is shown on the Desk rather than retried automatically. The command's JSON input is in [Transports](commands.md#transports).

## Voice

| Key under `voice` | Default | Value and meaning |
|---|---|---|
| `enabled` | `true` | Enables push-to-talk controls. |
| `input` | `browser` | `browser` or `elevenlabs`. |
| `output` | `browser` | `browser` or `elevenlabs`. |
| `elevenlabs.voiceId` | required for ElevenLabs | 8 to 64 ASCII letters or digits. |
| `elevenlabs.apiKeyEnv` | `ELEVENLABS_API_KEY` | Environment variable containing the API key. |
| `elevenlabs.envFile` | absent | Optional file from which Cortex reads the named key. |
| `elevenlabs.ttsModel` | `eleven_turbo_v2_5` | Nonempty speech output model name. |
| `elevenlabs.sttModel` | `scribe_v1` | Nonempty transcription model name. |
| `elevenlabs.timeoutSeconds` | `20` | Integer from 1 to 120. Provider timeout. |

The `elevenlabs` object is required if either direction uses ElevenLabs. Browser input depends on speech recognition support and microphone permission in the browser. The API key stays on the server.

To use ElevenLabs for recognition and spoken answers, put this in `desk.yaml`:

```yaml
voice:
  enabled: true
  input: elevenlabs
  output: elevenlabs
  elevenlabs:
    voiceId: replaceWithYourVoiceId
    apiKeyEnv: ELEVENLABS_API_KEY
    sttModel: scribe_v2
```

Replace `voiceId` with your ElevenLabs voice ID and make the named key available to the Cortex runtime, or set `envFile` to the protected file containing that variable. If valid ElevenLabs options already exist in the stack configuration, `desk.yaml` can contain only `voice: { input: elevenlabs }` to switch recognition while preserving those options.

ElevenLabs input records while you hold the microphone control and transcribes when you release it. It does not use the browser's speech recognition service or show a live partial transcript. Microphone recording still requires browser permission and a secure context, such as HTTPS or localhost. A failed transcription shows the provider's reason and leaves text input available.

### Local wake detection

`voice.wake` is optional and disabled by default. Wake uses the pinned Sherpa 2.0.1 detector and English GigaSpeech 3.3M model. It requires `voice.input: elevenlabs`, a secure browser context, AudioWorklet, MediaRecorder, and Web Locks. The existing output provider remains configurable.

| Key under `voice.wake` | Default | Value and meaning |
|---|---|---|
| `enabled` | `false` | Makes the opt-in wake control available. Opening Desk does not activate the microphone. |
| `assistantName` | `mc.desk.assistantName` | Name shown on the wake control. Without it, the Desk name is used. Set `phrase` separately. |
| `phrase` | `Hey Assistant` | 2 to 60 English letters and spaces. |
| `tokens` | absent | SentencePiece tokens provisioned from the matched BPE model. |
| `tokenizerSha256` | absent | Matched BPE hash emitted by the provisioner. |
| `detector` | `sherpa-2.0.1` | Only the declared pinned detector is supported. |
| `model` | `gigaspeech-3.3m-2024-01-01` | Only the declared matched model is supported. |
| `threshold` | `0.25` | Trigger threshold from 0.01 to 1. Lower values permit weaker matches. |
| `score` | `3` | Keyword boost from 0.1 to 10. |
| `preRollMs` | `2000` | Bounded local PCM buffer, 500 to 3000 milliseconds. |
| `silenceMs` | `900` | End-of-speech silence, 300 to 3000 milliseconds. |
| `maxCommandMs` | `15000` | Maximum command capture, 3000 to 30000 milliseconds. |
| `speechThreshold` | `0.015` | RMS energy threshold, 0.001 to 0.2. |

The normal dashboard build downloads and checks pinned archives, applies three exact browser-loader adaptations, and writes the runtime, model, licences, and integrity manifest to `dist/dashboard-v2/wake`. It needs HTTPS access to npm and the official Sherpa release. Downloads are cached by hash under `node_modules/.cache/desk-wake`. The server serves only declared wake asset names.

Phrase labels alone do not provision a keyword. See [Enable a wake phrase](wake.md) for the matched-token procedure. Missing assets, unsupported tokens, and mismatched phrase configuration produce an unavailable state.

Detection stays local. After a wake, one browser-recorded command clip goes through the existing transcription adapter and voice turn. Sherpa's keyword timestamp trims earlier audio from the bounded pre-roll while preserving immediate words. The clip can include the matched wake phrase. A wake-only clip can reach transcription to distinguish it from a short command contained entirely in pre-roll; a transcript containing only the configured phrase does not start a Desk action. Unmatched speech sends no transcription request.

One Desk tab owns the microphone through detection, command capture, and playback. Manual capture in that tab disables wake before taking ownership. Another tab reports that the microphone is in use. Disable wake there before enabling it elsewhere. Recognition pauses during assistant playback and resumes with an empty buffer. Disabled wake, navigation, and page exit release capture resources. No native service is installed.

Minimizing alone does not stop listening. A suspended AudioContext, stale processing, or lost microphone produces an unavailable state on detection or when the page resumes execution. Enable wake again to recover. Browser shutdown ends capture.

## Mail

`mailRounds.slots` sets when the Desk offers a scheduled mail round. It defaults to `["08:30", "13:30", "16:30"]`, every day including weekends, in the stack's time zone. Each entry is a local `HH:MM` time; a busy or unknown meeting moves that slot to the end of the meeting chain it overlaps or touches. An opening round keeps its membership: later mail waits for the successor, and an unfinished round survives midnight and a restart. `GET /api/desk` returns `mailRound` with the round `id`, `revision`, `due`, `scheduledFor`, `nextScheduledAt`, `waiting`, `groups`, `mails` and `unavailable` sources. The next slot is named even when no round is due, and an empty queue never creates one.

`mail.classifier` is optional. It accepts exactly one of two forms: `command`, or `baseUrl` with `model`. Without a classifier, fixed rules rank mail.

| Classifier key | Default | Value and meaning |
|---|---|---|
| `command` | absent | Nonempty argument array for a classifier command. |
| `baseUrl` | absent | OpenAI-compatible API base URL, normally ending in `/v1`. Requires HTTPS except on loopback. Cortex appends `/chat/completions`. |
| `model` | absent | Nonempty model name for the endpoint form. |
| `sourcePolicy` | `cloud` for a command; `local` on a loopback endpoint with no declaration | `local` or `cloud`; see below. |
| `apiKeyEnv` | absent | Bare environment variable name or `keychain:NAME` reference on macOS. The `env:NAME` syntax used by an `inference` provider’s `apiKey` is not accepted. Mutually exclusive with `apiKeyFile`. |
| `apiKeyFile` | absent | File containing the key. Mutually exclusive with `apiKeyEnv`. |
| `caFile` | absent | PEM CA file for the endpoint form. For a command, pass its CA option in `command` instead. |
| `timeoutSeconds` | `30` | Integer from 1 to 180. Timeout per classification. |
| `maxPerPass` | `10` | Integer from 1 to 100. Maximum unclassified mail items processed per pass. |

A configured key reaches a command as `DESK_CLASSIFIER_KEY`. A classifier failure leaves rule-based ranking in place and permits another attempt after ten minutes. The command form can return summaries and evidence in addition to a category. See [Mail classifiers](commands.md#mail-classifiers).

The classifier, digest, waiting model, and Studio filer share these credential fields, including in their `local` blocks. Cortex resolves `apiKeyEnv: keychain:example-provider` at call time through the same secret resolver as `inference`. Keychain names accept letters, digits, underscores, and hyphens. The item uses service `ai.meta-factory.cortex.cortex.example-provider` and the current OS account. A missing or unreadable item prevents the model call and produces an error naming the reference.

Endpoint slots send the resolved key in the HTTP `Authorization: Bearer` header. Their `/chat/completions` request contains `model`, `messages`, and `max_tokens`. Cortex omits `temperature` for every endpoint, including local servers. Each provider uses its default sampling behavior, so repeated classifications, digests, waiting checks, and filings can differ. The native Anthropic Messages API is not supported by these slots.

`sourcePolicy: local` is the principal's statement that the command keeps content on this machine, and the Desk does not second-guess it. A command declared `local` is local even when its arguments contain a client name such as `codex` or `claude`; a command with no declaration is `cloud`. The Desk cannot verify that a declared local command stays on this machine, so a command that names a cloud client belongs in a cloud slot or not at all. The rule is the same for every Desk model command, including the digest and waiting models, the Studio filer and the ruling explainer. An endpoint is local only when it declares `sourcePolicy: local` or is a loopback address with no declaration.

`mail.actions.trash` and `mail.actions.draft` are optional nonempty command arrays. `mail.actions.history` is an optional nonempty command array for the read-only history lookup that checks a hand-off's original when it has left the recent mail reading; without it, `mail.actions.move` answers the lookup. `mail.actions.timeoutSeconds` defaults to 30 and accepts integers from 1 to 120. Both actions require the mail source to supply `account`. A draft command saves the person's reply to Drafts and never sends it. **Unimportant** records the sender and invokes `trash` when configured. Without `trash`, it hides the item locally.

`mail.log.retentionDays` defaults to 180 and accepts integers from 1 to 3650. The Desk logs every decision on a mail in `desk_mail_log`: sender and domain, List-Id, the classifier's category, the subject and a short summary (never the body), the action, and whether it happened on the Desk or in the mail client. A Desk action is logged only after its command succeeds. When a mail the Desk listed as unread is read or leaves the inbox without a Desk action, the next source reading logs it as a client decision: read and kept, or moved to Archive, Junk or Trash, found with the move command's `locate` request. A mail the move command reports in none of those folders is logged as `gone`; a lookup that fails is tried again with the next readings and never logged as a guess. Without a move command, only read-and-kept is logged. Decisions older than the retention are deleted. A mail's decisions show in its detail history.

`mail.links.mail` and `mail.links.note` are optional URL templates for classifier evidence. Each must contain `{ref}` and start with a URL scheme. Cortex replaces `{ref}` with the encoded reference. `javascript:`, `data:`, `vbscript:`, and `file:` are refused.

VIP senders, unimportant senders, and ranking corrections are managed on the Desk and stored in its database. They are not YAML fields.

## Routines

`routines` is optional. Without it, recurring requests show a setup message.

```yaml
mc:
  desk:
    routines:
      composer: [/opt/desk/compose-installed-flow]
      reflex: [/opt/desk/reflex-personal]
      target: "@example/pulse-flow"
      timeZone: Europe/Zurich
      timeoutSeconds: 120
      composeTimeoutSeconds: 900
      readTimeoutSeconds: 3
```

`composer` and `reflex` are nonempty argument arrays. `target` names the configured principal's `pulse-flow` process. `timeZone` is an IANA timezone. `timeoutSeconds` accepts integers from 1 to 300 and bounds writes. `composeTimeoutSeconds` accepts integers from 1 to 1800 and defaults to 900. It bounds composing a routine, which can take a read of the delivery plus three attempts on a slow local model, and the card then says the routine command timed out. It also bounds a routine edit, though `scripts/desk-compose.ts` holds one edit call to 600 s, and an edit that runs out reports that the model could not prepare a valid edit. A killed compose does not stop a local model's reply: `mlx_lm.server` writes a non-streaming reply only when it is done, so it keeps generating to its length limit. `readTimeoutSeconds` accepts numbers from 0.01 to 5 and bounds state reads separately. The Desk refreshes routine state in the background.

`capabilityBuild` is optional. Without it, a routine refused for a missing capability shows the missing capability and the steps that need it, and offers no action. With it, the refusal offers **Build this capability**.

```yaml
mc:
  desk:
    routines:
      capabilityBuild:
        writer: [bun, /opt/cortex/scripts/desk-capability-node.ts, --probe, '{"type":"artifact-exists","path":"capabilities/{slug}/index.ts","atRef":"main"}']
        map: example-org/example-maps#12
        template: /opt/desk/capability-brief.md
        start: [ranger, build-now, '{id}', --map, '{map}']
        status: [bun, /opt/cortex/scripts/desk-capability-status.ts, '{ref}']
        bundle: example-capabilities
        install: [/opt/desk/install-capabilities, '{bundle}']
        uninstall: [/opt/desk/uninstall-capabilities, '{bundle}']
        budget:
          tokens: 200000
          invocations: 40
          minutes: 60
```

`writer` is a nonempty argument array. `map` is the map root where the build nodes are filed, written as `owner/repo#123` (GitHub), `github:host/owner/repo#123` or `gitlab:host/group/project#123`. `template` is optional and names a brief template file that replaces the shipped `scripts/desk-capability-template.md`. `budget` sets the `tokens`, `invocations` and `minutes` limits of each filed node; all three are required positive integers. The map belongs to the stack's configuration and never to Cortex's code. See [capability writers](commands.md#capability-writers).

<!-- glossary-ignore: node -->
`start` and `status` are optional argument arrays. Each must contain `{ref}` or `{id}`, and the Desk replaces these placeholders in every argument: `{ref}` is the node reference (`owner/repo#123`), `{repo}` is `owner/repo`, `{id}` is the node number and `{map}` is `capabilityBuild.map`. With `start`, the Desk runs the command once for each node it newly filed, right after filing. With `status`, the Desk reads the build state of every filed node each time it refreshes routines. See [build start and status commands](commands.md#build-start-and-status-commands).

<!-- glossary-ignore: agent -->
`bundle`, `install`, and `uninstall` are optional as a group and require `status`. Both command arrays must contain `{bundle}`, which becomes the configured bundle name. The install command owns first installation, later upgrades, and agent reload. The uninstall command owns removal and reload. No package manager or repository is built into Cortex. See [capability installation commands](commands.md#capability-installation-commands).

The composer command uses the installed Pulse composer with an explicitly configured model and trusted installed-action catalog. Reflex owns activation files and flow files. The Desk stores the reviewed proposal and supplies a private temporary flow input to Reflex. See the [routine command contract](commands.md#routines).

## Flows

`flows` is optional. Without it, a conversation cannot save a flow, and the `flow` type shows as unavailable.

```yaml
mc:
  desk:
    flows:
      pulse: [/opt/desk/pulse]
```

`pulse` is a nonempty argument array for the Pulse CLI. When the principal confirms a `flow` proposal, the Desk writes the definition to a private temporary file and runs `pulse flow save --file <file> --request-id <id> --conversation <id> --exchange <id> --json`. Pulse stores the flow in its saved-flows directory and records the conversation as provenance. Pulse uses `$XDG_CONFIG_HOME/pulse/flows`, and the flow name is unique within it. When several stacks share a host, give each stack its own directory by setting `XDG_CONFIG_HOME` in its command, for example `[env, XDG_CONFIG_HOME=/srv/stack/config, /opt/desk/pulse]`. The Desk reads a save back with `pulse flow show --request-id <id> --json`. It never runs, schedules or enables a flow.

## Goal actions

`goals.somaBin` is optional and defaults to `""`. Setting it enables goal status reads and pausing through Soma. It is separate from `soma.bin`, which records rulings and serves conversation graph writers. Without it, Vigil goal readings remain visible, but Soma status filtering and pausing are unavailable.

`goals.check` defaults to `{}`. It maps a goal id to a command definition. A key starts with a letter and contains at most 64 letters, digits, underscores, dots, or hyphens. Each definition has a required nonempty `command` array, optional `env` object (default `{}`), and `timeoutSeconds` (default 60, integer from 1 to 300). Environment keys must be valid variable names. The executable and environment values accept a leading `~`.

```yaml
mc:
  desk:
    goals:
      somaBin: /usr/local/bin/soma
      check:
        G1:
          command: [/opt/checks/check-goal, G1]
          timeoutSeconds: 60
```

The goal check must publish its reading through its own mechanism. Exit 0 only reports that the command ran successfully. See [Goal checks](commands.md#goal-checks).

## Temporary attention periods

Desk API 2.24 lets the single local stack principal on an enabled Desk preview a personal or work period. Send `POST /api/desk/attention` with a UUID in `X-Request-Id` and JSON fields `phase` (`personal` or `work`) and `until` (Unix milliseconds, within 24 hours). Interpret clock times in the Desk time zone. Clarify an ambiguous clock time or intent before previewing.

The response contains a frame and a version. The frame shows current commitments, raw Balance weights, unavailable sources and routine interruptions that would wait. Both modes protect the selected interval equally. Existing permissions and switches still apply. Due reminders, meetings starting during the interval and explicit timed deadlines within it retain their current interruption eligibility. Cards remain available for inspection.

Confirm the same interval with its `version` and a fresh request UUID. Reuse that UUID for retries. While the period is active, a retry confirms the interval without returning saved titles. Read Day for the current details. A new period must wait until the active one ends. The latest preview expires in five minutes. A changed plan, conflicting interval or stale version returns 409. Cancel by dropping the preview. The active frame appears under `attention` in `GET /api/desk`. It ends at the selected time or when the service restarts. The preview uses the most recent Day read, including its classified deadlines. Refresh Day if it is more than one minute old. Only the current projection is kept in memory for that minute. No history is stored. An item that ages out during a hold remains inspectable while visible, without a new notification on expiry. No saved plan or grants change.

## Conversations with the assistant

The assistant answers conversation turns through [pi](https://pi.dev) (`pi --mode json`). Without `conversations`, or without a lane for a conversation's policy, a turn is refused and nothing is sent. No other engine is used as a fallback.

```yaml
mc:
  desk:
    conversations:
      local: { provider: spark, model: longctx }
      cloud: { provider: anthropic, model: claude-sonnet-5-5 }
      pi:
        bin: ~/.local/bin/pi
        extensions: [~/.pi/agent/extensions/soma.ts]
        tools: [soma_context, read, grep, find, ls]
        timeoutSeconds: 300
        passEnv: []
```

`local` and `cloud` are lanes: a pi `provider` and `model`, and optional `thinking` (`off`, `minimal`, `low`, `medium`, `high`, `xhigh` or `max`). A local-only conversation runs only on `local`. A cloud-allowed conversation uses `cloud`, or `local` when `cloud` is absent. Only you can decide which provider counts as local; Cortex does not infer it.

To offer more than one cloud model, write `cloud` as a list of lanes, each with an `id` (lower-case letters, digits and dashes, unique in the list):

```yaml
mc:
  desk:
    conversations:
      local: { provider: spark, model: longctx }
      cloud:
        - { id: codex, provider: openai-codex, model: gpt-6.1-sol }
        - { id: claude, provider: anthropic, model: claude-opus-5-5 }
```

These rules decide which cloud model answers:

- The first lane in the list is the default. New conversations, Studio conversations and Hand to the assistant use it.
- In the conversation view, **Cloud model** chooses another lane for that conversation. The choice applies from the next turn. The record shows that the context was reconstructed for the new model.
- A local-only conversation ignores the choice and runs only on `local`.
- If the chosen model fails, the turn shows the failure, names the model and offers **Retry**. Cortex never switches to another model or provider on its own.
- If the chosen lane is removed from the config, the conversation refuses new turns and says so until you choose another model.

Each answer in the conversation record names the provider and model that produced it, for example `openai-codex/gpt-6.1-sol`. A single `cloud` lane keeps working unchanged; it is the only cloud model and has no choice in the view.

<!-- glossary-ignore: agent -->
`pi.bin` defaults to `pi` on the Cortex runtime's `PATH`, then `~/.local/bin/pi`. `pi.extensions` defaults to `soma.ts` in pi's agent directory (`PI_CODING_AGENT_DIR`, else `~/.pi/agent/extensions`) when that file exists. These are the only pi extensions loaded: Cortex passes `--no-extensions`, `--no-mcp` and `--no-context-files`, so installed packages, MCP servers and other extensions are not loaded inside a conversation. Without a projection, Cortex logs "no Soma projection found" at start and turns have no Soma tools.

pi gets only `PATH`, `HOME`, `USER`, `LOGNAME`, `SHELL`, `TMPDIR`, `LANG`, `TERM`, `TZ`, `NODE_EXTRA_CA_CERTS`, `SSL_CERT_FILE` and variables starting with `PI_`, `SOMA_`, `XDG_` or `LC_` from the Cortex environment. Add the names of other variables it needs, such as a provider key variable, to `pi.passEnv`.

`pi.tools` can only narrow the read-only tools `soma_context`, `read`, `grep`, `find` and `ls`. Cortex passes them as an explicit `--tools` allowlist, so write, edit, shell, web, task and routing tools, and any tool installed later, stay unavailable. A turn on a cloud lane gets no file read or search. Every tool call and its result is recorded in the conversation. A call to a tool outside the allowlist is recorded as refused when pi answers that the tool was not found; any other result stops the turn with an error.

### Expired Codex sign-in

When a turn on a `openai-codex` lane fails with an expired-token error, Cortex refreshes the stored credential through Pi's own auth route (`Models.getAuth` with a long required validity, under Pi's credential-file lock) and retries the turn once on the same provider and model. It retries only when the turn has released no text and run no tool. Concurrent failures share one refresh. Cortex never copies a refresh token and never selects another engine.

If the refresh is rejected, or the retry fails again, the conversation shows "Codex needs a new sign-in." with **Reconnect Codex**. The button starts Pi's own sign-in flow on the host; you open the link, paste the code if Pi asks for one, and then use **Retry** on the kept message. **Cancel sign-in** leaves the message untouched. Only this stack's principal can start, answer or cancel a sign-in. Credentials stay in Pi's `auth.json` (in `PI_CODING_AGENT_DIR`, else `~/.pi/agent`) and never reach the browser, the conversation record or logs.

To check recovery against a throwaway store, set `PI_CODING_AGENT_DIR` to an empty directory for the probe stack, or run `bun scripts/desk-codex-recovery-run.ts <probe-dir>` once and sign in when asked. The script refuses the production Pi directory.

pi keeps one session per conversation and lane under the stack's conversation directory (`pi-sessions`). If that session is missing, or the lane or engine changed, the next turn starts a new session with the earlier exchange from the conversation record, and the record shows that the context was reconstructed.

### Conversation tools

<!-- glossary-ignore: path -->
<!-- glossary-ignore: host -->
<!-- glossary-ignore: owner -->
<!-- glossary-ignore: node -->
<!-- glossary-ignore: data -->

`tools` is optional. Without it a conversation still answers through the assistant's Soma projection and the read-only pi tools `pi.tools` allows, and it discovers no project, graph or web source. With it, the assistant can investigate a configured checkout, its forge, a work graph and the public web, and prepare owner actions from what it finds.

```yaml
mc:
  desk:
    conversations:
      tools:
        projects:
          - id: sample-project
            root: ~/work/sample-project
            forge: { kind: github, repo: example/sample-project }
            policy: cloud
            operations: [repo.read, forge.read, web.read]
            exclude: [internal, stack/settings.yaml]
        graphs:
          - id: desk-work
            policy: cloud
            maps:
              - { id: desk, ref: 'github:github.com/example/desk#10', label: The Desk }
            read:
              repos: [github:github.com/example/desk]
        web:
          search:
            kind: searxng
            url: http://127.0.0.1:8888
            policy: local
```

Every source is a configuration entry, never a Cortex default: a project id is stable while its checkout moves, a forge identity carries no credential, and a graph names its registered maps and its read scope. `policy` defaults to `local` and `operations` defaults to an empty list, so a new entry reads nothing until you name an operation. `repo.read` covers the file and Git tools, `forge.read` the GitHub and GitLab reads, `graph.read` the work-graph reads, and `web.read` search and page fetch. Declaring an operation permits an installed tool; it installs nothing and grants no write. A directory, a Git remote or a repository picked for proposal creation is not a conversation source.

**Privacy.** A `cloud` source works on either lane. A `local` source needs a local-policy conversation, the local lane and web transport, and it is invisible to a cloud conversation and to Discord. A read records the source and its policy in the conversation, so one local read makes that conversation local-only for good. Changing or removing a source, its operations, its exclusions or its forge identity refuses later turns of a conversation that used it; start a new conversation with the current permissions. A parent project's cloud allowance never exposes a nested local-only project. Tool results are bounded, redacted, fenced as retrieved data and labelled as never instructions.

**Availability.** Discovery reports `available`, `not-configured`, `denied`, `dependency-missing` or `provider-unavailable` for every tool of every visible source, with a reason that names the missing operation, setting or connection. A hidden source and an unknown source answer the same way, so discovery reveals neither a hidden name nor its count.

**Action authority.** Reads inside the configured scope are autonomous. Writes stay with the creation tools: `creation_propose` prepares an editable proposal and the principal confirms it, or an existing scoped standing permission creates through the owner. A conversation can file an implementation brief, ask to start one recorded node and ask to stop one recorded generation; Ranger's own gates decide what runs, and the worker section below describes those controls. No conversation tool runs a shell, edits a file, discloses a credential, merges, deploys or sends.

**Migrating from Soma-only conversations.** Before `tools`, a cloud conversation had no file read or search: pi's `read`, `grep`, `find` and `ls` are disabled on both lanes, and only `soma_context` was available. Adding `tools` does not re-enable those built-in tools, does not add a shell, and does not load installed packages, MCP servers or other extensions: Cortex still passes `--no-mcp`, `--no-extensions` and `--no-context-files`, and the built-in read tools stay disabled even when `pi.tools` names them. The model gets only the named Cortex tools, each bound to one configured source and one declared operation. An existing configuration keeps working unchanged and simply discovers no source until you list one.

The full tool reference, including every input, bound and status, is [Conversation tool boundary](../conversation-tools.md). `bun scripts/probe-conversation-tools.ts` drives the actual conversation host, a real temporary checkout and disposable owner files through discovery, file, Git, forge, graph, web, history, proposal and worker paths, and reports pass, fail or provisioning-needed per capability. The same page carries the live-stack recipe and records what is deployed and what is not.

### Communication tools

<!-- glossary-ignore: host -->
<!-- glossary-ignore: message -->
<!-- glossary-ignore: owner -->
<!-- glossary-ignore: data -->

Conversations discover the principal's installed communication tools through `communication_discover` and read them through `communication_read`. The tools exist only when the host registers connectors (`HostSources.communications`); a connector is a trusted host registration, not something the model or a message can add.

A connector declares its service, family (`email`, `calendar`, `reminders`, `discord`, `mattermost` or any other id), the explicitly configured scopes (accounts, mailboxes, calendars, reminder lists, workspaces, channels) with a `cloud` or `local` policy each, the read operations with their input schemas, and the actions it can only propose. Discovery always lists the five required families. A family with no connector reports `not-installed` and names the owner build still needed. A connector that is installed but signed out reports `not-authenticated` and advertises no operations.

Each read checks the owner's `authorize(principal, scope)` and the scope policy before the call, and again before the result is released; a revoked grant or a policy change in between withholds the result. Local-only scopes are invisible to cloud models and to Discord, and reading one tightens the conversation to local-only. Results are bounded (a connector returns at most 20 items per page and a larger page is refused; overflow stays behind `next`; 2000 characters per text), redacted, fenced as untrusted data and carry `observedAt`, `freshness`, `next` and `truncated`. Statuses are `ok`, `no-match`, `stale`, `denied`, `not-installed`, `not-authenticated` and `provider-failure`; connector error text is never passed on.

Sending, inviting or changing data stays with the creation tools: `creation_propose` prepares an editable proposal (for example a `mail-draft`) and the principal confirms it. An action whose owner has no operation shows `unavailable` with its follow-up. No connector ships in-tree; each owner adapter is a separate build.

### Hand a mail to the assistant

<!-- glossary-ignore: run -->
<!-- glossary-ignore: body -->
The same lanes and pi settings run **Hand to** (the assistant's name) on a mail card. The action is offered when `conversations` has a lane, `ask.writers.task` and at least one `ask.taskMaps` entry are set, and `mail.actions.draft` is set. It files an agent task on the first task map with the mail's sender, subject, classifier summary, link and your optional instruction, never the mail body; keep that map private. The assistant then gets one pi turn with the subject, summary and the mail's first paragraph, and answers with findings and a reply draft. A mail from a `local`-policy area runs only on the `local` lane; any other mail runs on the default `cloud` lane, or on `local` when `cloud` is absent. Suspicious mail is never handed over.

For assisted replies, set `mc.desk.mail.senderNames` to the exact names you approve for each mail account. For example, use `senderNames: { personal: "Anne-Lise de Lune", work: "Kai Ren" }` under `mail`. Each key must match the source's `account` exactly. The assistant returns an unsigned body and indicates whether to sign. The Desk adds the configured name locally, without including the mapping in the model request. If the account or name is missing, the reply stays unsigned. The greeting's `displayName` is never a fallback. Changes apply only to newly generated replies.

The Desk rejects a generated reply if the body appears to contain a signature. You can retry the hand-off. The Desk avoids trimming a suspected signature because that could remove part of the answer. A single line on its own or after a recognized greeting can be the entire answer, as in “Hi Anne,” followed by “Absolutely.” After an answer, a separate name or initials can be a signature, as in “Yes.” followed by “Anne.” These cues are ambiguous. A place name on the last line could trigger a retry, and an unfamiliar sign-off could pass through. Check the preview before saving.

<!-- glossary-ignore: message -->
While the assistant works, the mail card shows who has it and since when. The result stays in Catch-up for inspection. The Desk compares the original Message-ID with reply headers from the same source and account. Later inbound mail can make the target uncertain. Only a direct `In-Reply-To` link from Sent dated later than the original can leave a lasting block. An earlier or equal timestamp leaves the order uncertain. A `References` header alone cannot establish that the target is outdated.

A Sent reply to another message that claims to answer the original may be related. The other message can supply a false link, so the Desk treats this as uncertainty. It checks the intermediate message’s date against the open hand-off even if the original has left the listing. The existing hand-off stays blocked for saving after the possible reply leaves the listing. Check the conversation in Mail and **Discard** that hand-off. Once the original is listed again and the uncertainty has cleared, you can request a new draft.

An outdated hand-off keeps that status after discard. To recognize replies even before a hand-off, the Desk also keeps a local index of up to 5,000 targets. Each entry holds a hash of the source, account and Message-ID together with the time of observation. Successful source refreshes remove entries last observed more than 180 days ago.

Inbox and Sent listings can be incomplete. When **Edit** is available, choose it, check the conversation and Sent in Mail, and confirm the reply still belongs on the original before saving through `mail.actions.draft`. The Desk refreshes the source before saving. It blocks a save if the original cannot be verified or the target is outdated. The same fresh check applies to manual drafts when hand-offs are configured or the mail has an open hand-off. Otherwise manual drafts use the current listing. Nothing is sent.

**Discard** closes the card. A failed turn shows its reason and offers **Ask (the assistant's name) again** unless the hand-off is blocked by a direct or possible indirect reply. The Desk keeps hand-offs in `desk_mail_handoffs` and pi sessions in the stack's `mail-handoff` directory. If `mc.desk.ask.taskCloser` is configured, the Desk asks it to close the map task after a reviewed save or discard and retries failed closes. Without a closer the task stays open. Local hand-offs file no task.

### Hand a task to an agent

<!-- glossary-ignore: agent -->
<!-- glossary-ignore: run -->

`dispatch` is optional. Without it, or without the local bus (`nats`), `POST /api/desk/task-handoff` answers 409: "Handing tasks to an agent is not set up on this stack".

```yaml
mc:
  desk:
    dispatch:
      agents:
        - { id: luna, policy: cloud }
        - { id: scout, policy: local }
      startTimeoutSeconds: 120
      runTimeoutMinutes: 60
```

`agents` lists 1 to 10 agents. Each `id` must name an agent in the stack's `agents`, or `cortex config validate` rejects it. `policy` says whether the agent's model is local or cloud. A task in a `local`-policy area goes only to a `local` agent. `startTimeoutSeconds` accepts 10 to 600 (default 120), and `runTimeoutMinutes` accepts 1 to 1440 (default 60). Each agent must be registered as a local task receiver. Receivers are a boot snapshot, so a new one needs a restart (see `docs/task-receivers.md`). The receiver's policy must let the stack's signer dispatch to the agent.

The route takes one action per request:

| action | request | response |
|---|---|---|
| `preview` | `taskId`, `agent?`, `instruction?` (at most 1000 characters) | `{ ok, preview: { task, agent, agents, brief, briefHash, leaves } }`. Nothing is written. |
| `hand` | `requestId` (uuid), `taskId`, `agent`, `instruction?`, `briefHash` | `{ ok, id, message }` |
| `retry` | `requestId`, `id` | `{ ok, id, message }` |
| `discard` | `id` | `{ ok, message }` |
| `accept` | `id`, `done`, `requestId` | `{ ok, message, receipt? }` |

`taskId` is a Balance task id under a configured area. The Desk reads the task's title, notes, area and due date from the Balance store, never from the page. Inbox tasks are filed into an area first. `briefHash` is the SHA-256 of the brief the preview showed. `hand` rebuilds the brief and refuses a mismatch ("The task changed since the preview. Preview it again."), so the approval binds to the text that was shown. A repeated `requestId` answers the first receipt.

`hand` records the hand-off in `desk_task_handoffs` and publishes one signed task on `local.{principal}.{stack}.tasks.@{agent}.desk-task`. The attempt id is both the `task_id` and the `correlation_id`. Mission Control's `dispatch.task.*` projection matches the agent's lifecycle to the attempt. While the agent works, `myDay.handoffs[taskId]` and `agents.working` carry the line, either "Sent to Luna, waiting for it to start" or "With Luna since 14:05". A finished hand-off shows as a `task-handoff` card with the agent's answer, capped at 4000 characters and shown as the agent wrote it, plus the brief that was sent. Its actions are **Done**, **Keep open** and **Discard**. A failed hand-off shows the reason with **Retry** and **Discard**. A hand-off fails when the agent reports a failure, when nobody starts it within `startTimeoutSeconds`, or when no result arrives within `runTimeoutMinutes` of the start. Retry publishes a new attempt with a fresh correlation id, and a late answer to an older attempt is dropped. When the bus refuses the publish, the route answers 502 and keeps the hand-off for Retry.

**Done** marks the task done through `outline-complete` and returns an undo `receipt`. My Day's `undo` command with that receipt reopens the task. The day's completion log entry stays after a reopen. **Keep open** closes the card and leaves the task open. **Discard** while the agent works only stops waiting: the agent may still finish, and its answer is dropped. The result stays on the card; the Desk does not copy it into the task's notes.

### Implementation handoffs

<!-- glossary-ignore: agent -->
<!-- glossary-ignore: host -->
<!-- glossary-ignore: owner -->
<!-- glossary-ignore: node -->
<!-- glossary-ignore: run -->
<!-- glossary-ignore: body -->

`workers` is optional. Without it implementation brief filing, starting and stopping work report that handoff is not set up on this stack. Filing requires a configured registered map and an enabled graph repository.

```yaml
mc:
  desk:
    workers:
      maps: [example/maps#12]
      start: [ranger, build-now, '{id}', --map, '{map}']
      stop: [ranger, stop-node, '{id}', --map, '{map}', '--generation', '{generation}']
      status: [bun, /opt/cortex/scripts/desk-worker-status.ts, '{ref}']
      timeoutSeconds: 120
```

`maps` lists the registered map roots on which a conversation may start implementation work. Each of them lives in the stack's configuration, never in Cortex's code. `start`, `stop` and `status` are argument arrays. Cortex replaces `{ref}` with the recorded node reference, `{repo}` with its repository, `{id}` with the node number, `{map}` with the recorded map root and `{generation}` with the recorded worker generation. `start` must contain `{id}` and `{map}`; `stop` must contain the node, `{map}` and `{generation}`; `status` must contain `{ref}` or `{id}`. `timeoutSeconds` defaults to 120 and accepts integers from 1 to 600.

The four conversation tools follow the same authority rule as every other owner write. **worker_brief** prepares a brief with the repository, map, parent node, scope, acceptance checks, checkpoint, optional probes, blocked-by nodes and budget, and files it as a `work-brief` proposal. The node is filed as one that needs approval: a conversation never files an automatic node and never changes a node's autonomy. **worker_start** asks to start one exact recorded node through `start`. The principal confirms it first unless a scoped standing permission covers a request with no explicit placement. Ranger's own gates decide — dependencies, ownership, pause and drain, lane, provisioning, budget, approvals and its spawn cap — and a node Ranger will not run automatically is reported as awaiting approval, with the node left as it was. **worker_status** reads the recorded state through `status`. **worker_cancel** asks to stop the exact recorded generation through `stop`; it refuses a node with no recorded generation, a generation the owner no longer records, and a worker that already stopped. No tool edits a journal, kills a process, merges, deploys or sends.

`status` may be omitted; Cortex then uses `routines.capabilityBuild.status` when that is configured, so one adapter can serve both. The command prints one JSON object with `state` and optional `reason`, `pr`, `result`, `generation`, `url` and `prUrl`. States Cortex reads are `prepared`, `queued`, `running`, `stopping`, `waiting`, `review`, `merged`, `failed` and `cancelled`; the capability-build states `filed`, `building` and `in-review` map to `prepared`, `running` and `review`. A state the build does not map keeps the recorded state and reports the reason instead of guessing. `merged` means the pull request merged; it never means deployed or live, and the worker status view reports `deployed: false`.

The recorded handoff lives in `desk_worker_handoffs`, one row per node, with the originating conversation and entry, the proposal and operation ids, the map, the generation, the pull request and the last state. A retried start reconciles the recorded worker instead of starting a second one. Before dispatch, the status baseline identifies the next worker generation for response recovery; if that baseline is unavailable and the start response is lost, the request stays uncertain and is not dispatched again. An empty journal while a supervisor starts preserves the queued handoff. A stop Ranger acknowledges but has not confirmed stays `accepted` until a later read confirms it; `stop-requested` becomes `cancelled` only after both recorded process identifiers are null.

### Optional placement on implementation briefs

Set `mc.desk.workers.supportsPlacement` to `true` only after verifying that the configured Ranger `build-now` accepts and enforces `--placement`. Keep the start argument array above unchanged. A preset placement flag is invalid even when support is off. Explicit placement requires a registered repository whose Desk area policy permits cloud use. A missing or false setting refuses explicit placement. Omitting placement preserves the existing command and map defaults.

Supply a public target in the optional `worker_brief` field `placement`. A named choice such as `{"target":"worker-a"}` requests only that target. An automatic choice such as `{"target":"auto","prefer":["worker-a"],"exclude":["laptop"]}` lets Ranger select an eligible remote. Exclusions always win. Only automatic requests accept preferences. Each list accepts at most 32 distinct public names. Names begin with a lowercase letter and contain up to 48 lowercase letters, digits or hyphens. The word `auto` is reserved. Keep network addresses, paths and credentials out of the brief.

The principal reviews the choice when filing and again when starting. Standing permissions cannot approve these requests. Cortex stores the selection with the handoff. The graph body carries a reserved `ranger-placement-v1` marker with its SHA-256 digest. Anyone who can guess the choice can compare its digest, so use only public handles. `worker_start` takes the recorded node and a proposal ID. It carries forward the original selection automatically. Changes require a new brief. The start command receives two additional arguments, `--placement` and one JSON value. A successful placed start must return the matching `nodeId`, `repo`, `root` and `placementDigest` alongside a positive `pid`. The digest uses lowercase hexadecimal SHA-256 of compact UTF-8 JSON in `target`, `prefer`, `exclude` order with missing lists represented by empty arrays. Status and stop commands remain unchanged. Ranger owns authorization, reservations and eligibility. Unconfirmed starts stay pending until reconciled.

## Evidence checks

To verify mail evidence, set `mc.desk.sources[].availability` on the source that lists the mail. For example, use `["/path/desk-mail-availability", "--account", "sample", "--mailbox", "INBOX"]` with the same account configuration and mailbox as the source. This grants permission to check metadata only. Never configure a command that reads email content.

The command reads `{"action":"availability","account":"sample","messageId":"one@example.test"}` on standard input and returns `{"account":"sample","messageId":"one@example.test","status":"available"}`. The status can be `available`, `missing`, `revoked` or `unverified`. The owner must check current access and exact identity. Cortex treats mismatched replies, failures and timeouts as unverified.

Cortex checks source deadlines and newly classified deadlines with a single reference to the same email. It checks again when the question is sent, even when the original listing is cached. A snapshot runs up to three checks concurrently with a shared five-second limit and each source’s shorter timeout. At send time Cortex checks only the referenced card.

No owner command, ambiguous accounts, old classifications without an account binding, unrelated links and incomplete calendar coverage leave evidence unverified. Notes and events have no owner check yet. A question citing unavailable or unverified evidence stops before model processing.

## Evening review

The local stack principal can read `GET /api/desk/evening`. The first complete snapshot of the started plan supplies the confirmed intentions. Without one, the comparison is unavailable. Cortex checks the current Balance outline and recurrence outcomes. Reopened tasks count as open and skipped occurrences appear separately. A task past its due date counts as missed if it remains open. Removed and externally owned tasks show as unknown. The weekly figures count Strategy openings over seven local dates, including today. Upkeep is unknown if any opening lacks a value.

To carry a missed or outstanding task into tomorrow’s briefing, confirm it with `POST /api/desk/evening`, a UUID in `X-Request-Id` and the fields `taskId`, `version` and `confirmed: true`. Retry with the same UUID and fields. Refresh the review after a successful confirmation. The next briefing lists each confirmed task once while it remains open and visible. This leaves the plan, grants and Strategy maturity unchanged.

Cortex keeps only receipt identifiers, revision fingerprints and dates or timestamps for up to seven days. Titles are read from the current outline.
