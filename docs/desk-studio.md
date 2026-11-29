# Desk Studio: thread files

The deterministic [Balance engine](../src/balance/README.md) supplies the scheduling core. The balance concept originates with **Life Balance, Llamagraphics, 1996–2016**. Cortex distributes this implementation under AGPL-3.0-only. The core has its own entry point and no Cortex dependencies; Mission Control stores validated state in its stack database. The engine slice adds storage and scheduling, with UI in a later slice.

The Desk Studio is a directory of Markdown files that holds the threads you think through with the assistant. Mission Control reads the directory on every request to `GET /api/desk/studio` and caches nothing. The files are the source of truth, so any tool that writes Markdown can read and append to them.

## Configuration

Add a `studio` block to `mc.desk` in the stack config, and give each area a model policy:

```yaml
mc:
  desk:
    studio:
      dir: ~/threads        # a git working tree; every Studio change is a commit here
      maxActive: 5          # optional; default 5
      personas: [A skeptic, A first-time visitor]
      yesFilter:            # optional; the questions asked when you open a thread
        - Does it keep my autonomy?
        - Is it a whole Yes?
    areas:
      - id: work
        label: Work
        policy: local       # local | cloud; default cloud
      - id: home
        label: Home
```

Without `desk.studio`, `GET /api/desk/studio` answers `{ "studio": null }`.

Without `yesFilter`, the Desk asks a default set: "Is this mine to do?", "Does it fit my capacity?" and "What will I stop doing for it?". The open dialog says which set it shows.

A thread's **effective policy** is the strictest policy of its areas: if any area is `local`, the thread stays on the local model. An area id that the config does not list counts as `local` and is reported as a problem.

## Directory layout

```text
<dir>/
  threads/<slug>.md      one file per thread
  drafts/<slug>.md       complete principal-edited Markdown draft
  drafts/<slug>.json     persisted draft revision and content digest
  inbox/<id>.md          captures that match no thread yet
  proposals/<id>.md      threads the assistant proposes
```

A slug or id is lowercase letters, digits and hyphens, and is the file name without `.md`. Mission Control ignores files that do not end in `.md` and files larger than 1 MB.

## Thread file

```markdown
---
type: question          # question | topic | making
areas: [work]           # one or more desk.areas ids
state: active           # active | parked | closed
opened: 2026-10-24
thinkTonight: false     # optional
closed: 2026-11-20      # optional
outcome: decided        # decided | shipped | dropped; required when closed
expect: I confirm My day on 4 of 5 weekdays.   # optional, for decided
reviewOn: 2026-12-15    # optional, for decided
---

## Question

How does the Desk become useful to someone else?

## Where I stand

Only the built-in sources count.

## Assistant's notes

### 2026-10-31T03:12:00+01:00
trigger: Stale thread: unchanged for 6 days
model: cloud

Three angles: ...

### 2026-10-31T03:14:00+01:00
trigger: Stale thread: unchanged for 6 days
model: cloud
kind: stand
because: Two of three personas have no mail adapter.

The threads are the product; the sources are the bonus.

## Material

- file: [BRIEF.md](https://example.org/brief)
- voice: Voice note, 29 Oct

## Log

- 2026-10-24: Opened

## Responses

### 2026-10-31T09:40:00+01:00
re: 2026-10-31T03:12:00+01:00

Lead with the Studio; the demo stack can wait.

## Outcome

It merges into the Desk.
```

Rules:

- Front matter is YAML between two `---` lines. Unknown keys are ignored.
- `## Question` is required. The other H2 sections are optional, appear at most once, and may come in any order. Other H2 sections are ignored.
- For a question, **Where I stand** is an optional one-line answer so far. An absent or empty section reads as `stand: ""`; the published field remains a string. Full reasoning belongs in notes and the [thread document draft](#thread-document-draft). Missing stand text never blocks draft reads, draft saves, thinking or closure. Existing multiline stands and topic or making stands remain readable without conversion. New question stand proposals and rewordings must use one line; the writer refuses multiline input instead of truncating it. Keeping an existing proposal preserves its text. <!-- glossary-ignore: thread, topic -->
- **Assistant's notes** are append-only H3 entries. Older files may head the section `## Ivy's notes`; the parser reads both, and a file with both headings reads the notes of each. The heading is an ISO time with a zone. Below it come metadata lines, then a blank line and the note text:
  - `trigger:` (required) names what started the note.
  - `model:` (required) names the model policy or model that wrote it.
  - `mode:` names the thinking mode; `run:` identifies the native Ranger job that wrote the note. Both are optional for older or manually written notes.
  - `kind:` is `note` (default), `stand` (a proposed change to "Where I stand"; the text is the proposed stand), `idea` or `relation` (a proposed relation; see below).
  - `status:` is `open` (default), `kept` or `dismissed`.
  - `because:` gives the reason for a `stand` proposal.
  - `relates:` (required for `relation`) names what the thread relates to, in the material item syntax: `thread: <slug>`, `goal: G5: one post a week`, `person: Ana`, or `link: [label](href)`. The note text says why.
  - `sample: true` marks an example note that no model wrote.
- **Responses** are your answers to the assistant, as H3 entries headed by an ISO time with a zone. An optional first line `re: <time>` names the note answered; the rest is the text. **the assistant waits on you** while the assistant's latest note has `status: open` and no response is dated at or after it.
- **Material** and **Log** are bullet lists. A material item is `kind: [label](href)` or `kind: label`; without a kind it is a `link`. A log item may start with an ISO date.
- Lines indented by two spaces under a material bullet are that item's **text**, with a leading `> ` removed; a blank line ends the text, so a paragraph break inside it is written as an indented `>` line, as the mail filer does: a mail filed with its text writes its first paragraph there, and you or the assistant can paste an excerpt under any item. Capture undo removes the bullet with these lines. Cortex never fetches a material link to get text.

## Inbox file

```markdown
---
at: 2026-10-30T18:20:00+01:00
via: voice
target:                 # optional: where the assistant would file it
  thread: open-source-desk
  reason: It is about newcomers to the Desk.
---
What if the demo stack had fake adapters?
```

## Proposal file

```markdown
---
type: question
areas: [work, home]
proposed: 2026-10-31T04:00:00+01:00
target:                 # required
  place: new
  area: work
  reason: It came up in three mails this week.
---

## Question

What should run on the local model?

## Why

It came up in 3 mails, 2 notes and one decision.
```

A `target` names either `thread: <slug>` (file into that thread) or `place: new` (open a new thread in a free place, optionally under `area`), and always a `reason`.

## API

`GET /api/desk/studio` returns:

- `maxActive` and `areas`, each with its `policy`.
- `active`: active threads, oldest-opened first. The first `maxActive` carry `place` (1 to `maxActive`); the rest carry `overCap: true`.
- `parked` (oldest-opened first) and `closed` (most recently closed first).
- `inbox` and `proposals`, oldest first. Proposals carry their effective `policy`, which also counts the `target.area`.
- `problems`: one entry per file that could not be read or parsed, with its `path` and a `reason`. A broken file never breaks the response.
- `board`: the coded facts a client draws the board from (see Board and last look).

Each thread carries its parsed front matter, `question`, `stand`, `notes`, `material`, `log`, `outcomeText`, its effective `policy`, its sparring `personas` and its `thinking` (see Sparring and Think now).

A material item carries `text` when the file holds indented lines under its bullet. The text is cut at 2000 characters, and a cut item carries `textTruncated: true`; the full text stays in the file. Control characters are removed. The response carries `"materialText": "untrusted"`: material text is data from mail and pasted sources, so a client renders it as plain text, never as Markdown or HTML, and never turns it into links.

`GET /api/desk/studio/relations?thread=<slug>` returns one thread's **Relates to** groups, computed on request and never stored:

```json
{
  "thread": "desk-open-source",
  "generatedAt": 1763070000000,
  "relations": { "threads": [], "goals": [], "events": [], "people": [], "decisions": [], "links": [] },
  "proposed": [],
  "context": "complete"
}
```

- Each relation carries `kind`, `key`, `title`, `why` (an English sentence), `basis`, and where they apply `open` (the other thread's slug), `href` and `at`.
- `basis` lists the rules behind the relation, so a client can word the reason in its own language. Each entry has a `rule`: `shared-source` (`source`, the shared material label), `goal-material` (`goalState` when the goal id resolves), `event-in-material` (`material`, the label that names the event), `event-in-question`, `person-material`, `same-area-word` (`area` id and `word`) or `kept` (`note`, the kept note's time). A related thread you also kept carries its derived rule and `kept`.
- `proposed` holds the open `relation` notes, newest first; Keep and Dismiss go through `POST /api/desk/studio/act`.
- `context` is `complete`, or `studio-only` when the Desk could not be composed; then `goals` come only from the material, `events` is empty, and the other groups are still served.
- With the Studio off the route answers `{ "relations": null }`. A malformed slug answers 400, an unknown thread 404. Responses are `Cache-Control: no-store`.

## Board and last look

Desk API 1.15.0 adds `board` to `GET /api/desk/studio` and the route `POST /api/desk/studio/look`. The board is served as codes and numbers; every English sentence stays in a client. The bundled Desk keeps its own wording and uses the same pure builder as the route.

`board.inbox` and `board.proposals` carry one `{id, target}` per capture and proposal, where `target` is `{kind: "thread", slug, place, why: "named-thread"}` for a target that names a placed thread, `{kind: "free", place, area, why: "first-free"}` with the lowest free place otherwise, `{kind: null, why: "thread-off-board"}` for a named thread that is not placed, `{kind: null, why: "no-free"}` when every place is taken, and `{kind: null, why: "no-target"}` when the file names no target.

`board.shared` lists each pair of placed threads that share a material source once as `{a, b, label}`. `board.freePlaces` lists the free place numbers in order, and `board.waiting` counts the placed threads whose latest note still waits on you.

`board.look` is the window the client words: `{since: now - 24h, kind: "day"}` without a stored look, `{since, kind: "overnight"}` when the last look fell inside the six hours before today started, and `{since, kind: "since-look"}` otherwise. Today starts in the server's time zone.

`POST /api/desk/studio/look` takes no body and stores the request time as this principal's last look for this stack, answering `{ok: true, at}`. The stored look is one row per principal and stack in the Desk database. Reading the Studio never writes it. With the Desk or the Studio disabled the route answers the same disabled response as the other Studio routes and stores nothing.

`GET /api/desk/studio` uses the stored look, so every client reads the same board.

## Thread document draft <!-- glossary-ignore: thread -->

Desk API 1.14.0 adds `GET /api/desk/studio/{thread}/draft` and `PUT` on the same route. These routes require the existing principal authority and HTTP Host and Origin checks. Every response carries `x-desk-api-version` and successful reads and saves carry `Cache-Control: no-store`. <!-- glossary-ignore: thread, host -->

GET returns `{text, revision, editable}` for question, making and topic threads. An older thread without a draft returns empty text. Its initial opaque revision derives from its persisted creation history. Draft revisions survive process restarts and remain unchanged by notes, stands or thread metadata edits. <!-- glossary-ignore: thread, topic -->

PUT accepts `{text, revision, requestId}` and returns the current saved shape. `revision` must match the last read. `requestId` uses the Studio request identity format: 8–64 word characters or hyphens. Each successful save persists a fresh revision, including when text returns to an earlier value. Retrying a recorded request returns the current draft without another write or revision, including after restart or a later save.

Drafts preserve complete Markdown, including headings, horizontal rules, line endings and surrounding whitespace. The limit is 1,048,576 UTF-8 bytes of decoded text, inclusive. JSON escapes do not count toward this limit. Larger text returns 413 before any file or Git change. Malformed input returns 400, an unknown thread returns 404, and a read or write failure returns 500. A missing or corrupt saved draft never reads as an empty legacy draft. <!-- glossary-ignore: thread -->

Active drafts are editable. Parked and closed drafts return `editable: false` and refuse writes with 409. A stale revision also returns 409. These refusals include the current `text`, `revision` and `editable`. A dirty Studio can refuse a save with 409. Draft reads and writes wait for a live writer. Empty legacy revisions are cached until Git HEAD changes, so repeated reads avoid history searches. An unavailable or abandoned write lock returns 503. The shared Studio transaction serializes competing clients and commits the text, revision metadata and request identity together.

The document lives in `drafts/<validated-thread-slug>.md`, separately from `threads/*.md`. Drafts do not enter thread listings or capture search. Assistant read tools gain no draft write operation. This document is separate from the unsent Studio session composer draft described under Live discussions. <!-- glossary-ignore: thread -->

`StudioThread.stand` is the optional answer so far. `DeskStudioDraft.text` carries the complete document. Saving either never copies its text into the other. Desk API 1.15.1 states these roles. It also refuses, with 409, a new question stand that is empty or contains a line break, whether it comes from a conversation stand note, a session proposal or a reworded stand idea. It removes no field and rewrites no stored stand.

Run `bun scripts/probe-desk-studio-optional-stand.ts` to verify a question without a stand can read and edit its full draft. The probe uses a disposable development stack and checks that legacy multiline stands round-trip unchanged. <!-- glossary-ignore: run -->

Run `bun scripts/probe-desk-studio-draft.ts` to verify HTTP round-trip, a stale-save refusal, process restart persistence, request replay and unchanged notes and thread listings. The probe starts a development Cortex runtime using a disposable Git-backed Studio and temporary HOME. It never reads a principal's Studio. <!-- glossary-ignore: thread, run -->

### Immutable draft snapshots

Desk API 2.0.0 adds draft snapshots and is a major version: a `park` or `close` that 1.x accepted now refuses when its thread has a saved draft and the request has no `draftRevision`. A client checks for major 2 on `GET /api/desk/contract` and sends `draftRevision`, using the opaque revision from GET or PUT. Every previously saved draft requires it, including a draft saved as empty. A missing or stale revision returns 409 with the current `text`, `revision`, and `editable`. The thread and snapshot history stay unchanged. A never-edited legacy empty draft may still park or close without this field. Conversation close also accepts `draftRevision`. Existing outcome validation still applies. <!-- glossary-ignore: thread -->

A successful park or close stores `{id, revision, transition, at, text}` in the same Git transaction as the state change. `transition` is `park` or `close`; `at` is a UTC ISO timestamp. The draft becomes `editable: false` in that committed state. Snapshot text preserves the approved draft exactly. A shipped outcome requires nonblank draft text. A link with a description counts as text. Decided and dropped outcomes can preserve an empty draft. The act's short `text` summary, `expect`, and `reviewOn` remain separate from the full answer and reasoning.

- `GET /api/desk/studio/<thread>/draft/snapshots` returns `{snapshots: [{id, revision, transition, at}]}`, ordered by timestamp then id.
- `GET /api/desk/studio/<thread>/draft/snapshots/<snapshot>` returns that snapshot's metadata and stored `text`.

Both routes use the current draft's Host, Origin, and identity gates and send `Cache-Control: no-store`. Thread ids use the existing lowercase Studio slug form. Snapshot ids are lowercase version-4 UUIDs. Invalid identifiers return 400; an unknown thread or snapshot returns 404. Reads return stored snapshot text independently of later draft changes. <!-- glossary-ignore: thread -->

Unpark restores draft editability. Later edits and transitions append distinct snapshots without changing earlier files. Successful request retries return the recorded transaction without adding snapshots. Failed transactions restore the thread and remove any new snapshot. Snapshot files live under `draft-snapshots/<thread>/<snapshot>.json`, outside `threads/*.md` scanning. <!-- glossary-ignore: thread -->

The combined open or unpark act can park a never-edited empty thread to make room. If the target has an edited draft, first park it explicitly with its `draftRevision`, then open or unpark the other thread. <!-- glossary-ignore: thread -->

`bun scripts/probe-desk-studio-draft-snapshots.ts` runs the HTTP workflow against a disposable Git-backed development stack. It checks stale close refusal, exact parked text, unpark and edit preservation, retry identity, and blank shipped refusal.

## Thread page

Opening a thread on the board zooms the card into its thread page; `?desk=studio&thread=<slug>` holds the open thread, so reload and the browser's back button work. With `prefers-reduced-motion`, the page opens and closes without animation. Keep, Dismiss, Close with an outcome, Park, Bring back, Think tonight and the response box write to the files (see Changes). Discuss stays disabled until live sessions with the assistant arrive.

**Relates to** is derived on every render, never stored. The page and `GET /api/desk/studio/relations` share one rule and one context builder (the Desk's goals and its today and coming events):

- **Threads**: active or parked threads that share a material item (equal `href`, or equal labels after normalisation). A related thread opens in place.
- **Goal it serves**: material items of kind `goal`. A label that starts with a goal id (`G5: one post a week`) takes its name and state from the Desk's goals.
- **Coming up**: upcoming calendar events from the Desk's calendar sources whose title (at least 4 characters) appears as whole words in a material label or in the question. At most five, soonest first.
- **People**: material items of kind `person`, `people` or `contact`. Free text is never searched for names.
  A mail filed into a thread with Add to thread (or an attach rule) writes `- person: <display name>` under its capture line. Nothing is written for a mail without a display name, or with an address as its name, or when the thread already names that person: a `person`, `people` or `contact` item, or a kept person relation, whose label equals the name after lowercasing and folding punctuation and spaces. The address is not compared.
- **Decision journal**: closed threads that share a material item, or that share an area and a rare word in the question, expectation or outcome. A word counts when it has at least 4 letters, is not a common English or German word, and appears in no more than a quarter of the Studio's threads (at least two). A decision opens in place.
- **the assistant proposes**: open `relation` notes, each with Keep and Dismiss. A kept relation joins its group (`thread`, `goal`, `person`/`people`/`contact`) or **Also related** for any other kind; a dismissed one disappears.

Goals, events and people link to their `href` when the material or the event has one.

## Changes

`POST /api/desk/studio/act` changes the Studio. It passes Mission Control's rebind and identity gates like every Desk write; it needs no step-up code. The body names an `act`, its fields, and a `requestId` (8 to 64 letters, digits, `_` or `-`):

| act | fields | writes |
| --- | --- | --- |
| `spar` | `thread`, `mode` | enqueues native `assistant-think`; its eventual note is a separate git commit |
| `respond` | `thread`, `text` | a Responses entry; clears "(name) waits on you" |
| `keep`, `dismiss` | `thread`, `note` (the note's heading time) | the note's `status:`; keeping a `stand` also replaces "Where I stand" |
| `park` | `thread`, optional `draftRevision` | `state: parked` and an immutable draft snapshot |
| `unpark` | `thread`, `park` when every place is in use | `state: active` |
| `think` | `thread`, `on` | `thinkTonight` |
| `close` | `thread`, `outcome`, `text`, optional `draftRevision`; `expect` and `reviewOn` when decided | `state: closed`, `closed`, `outcome`, the Outcome section and an immutable draft snapshot |
| `open` | `from` (`proposal` or `capture`), `id`, `area`, `park` when every place is in use, optional `answers` | a new `threads/<slug>.md`; removes the proposal or capture |

Rules:

- Each file-writing act changes the files and makes one commit whose subject names the act (`Studio: Answer Mira on desk-open-source`, with the configured `mc.desk.assistantName`) and whose body carries `Desk-Request: <requestId>`. Each changed thread's Log gains one line.
- A request id that is already in the history is answered with that commit, and nothing is written again, also after a restart.
- A directory that is not a git working tree, or that has uncommitted changes, is refused with a 409 and a clear error; nothing is written. A failed commit puts the files back.
- Opening or bringing back a thread while `maxActive` threads are active needs `park`, an active thread to park; without it the answer is a 409 with `needsPark: true`.
- `open` from a proposal keeps the proposal's areas, with the chosen `area` first; an `area` outside them replaces them. A capture becomes a `question` thread in the chosen `area` with the capture as material. Yes-filter `answers` map a question from the filter to an answer of up to 300 characters; the page sends `yes`, `not sure` or `no` for each question but the last, and free text for the last one. Answers to questions the filter does not ask are ignored. They land in a `## Yes-filter` section, and the Log line counts the yes, not sure and no answers.
- File-writing acts answer `{ ok, message, commit, replayed, studio }`, where `studio` is the fresh `GET /api/desk/studio` view, so the page redraws without waiting for its next poll.

## Capture filing

The command bar recognises `capture: <thought>`, `thought: <thought>`, and `studio: <thought>` as a Studio capture before it asks the parser command, so a configured parser cannot turn the thought into another kind. Confirmation files the capture. When File thoughts in the Studio is promoted to Handle this yourself, the command bar files captures immediately. Stop doing this on your own restores confirmation.

The optional `mc.desk.studio.filer` uses an OpenAI-compatible endpoint:

```yaml
filer:
  baseUrl: https://models.example.org/v1
  model: capture-model
  apiKeyEnv: CAPTURE_MODEL_KEY
  timeoutSeconds: 30
  local:
    baseUrl: http://127.0.0.1:8080/v1
    model: local-capture-model
```

The endpoint fields match the mail classifier's endpoint form: `baseUrl`, `model`, optional `apiKeyEnv` or `apiKeyFile`, optional `caFile`, and `timeoutSeconds`. `apiKeyEnv` accepts an environment variable name or a `keychain:NAME` reference on macOS. See [Desk model credentials](desk/configuration.md#mail). The `local` block accepts the same fields. The filer sends only the capture and each active thread's slug, question, and stand. If any active thread has a local policy, it uses `local` exclusively. A missing local endpoint never falls back to the other endpoint. <!-- glossary-ignore: thread -->

The model returns `{ "thread": "slug or null", "match": true, "reason": "one sentence" }`. A clear match appends one Material bullet and a Log entry. No match, an unknown slug, a missing endpoint, or a model failure saves `inbox/capture-<id>.md`. A valid thread suggestion with `match: false` becomes the inbox file's `target`.

Every successful filing appears in Done for you, with the reason and Undo. Undo removes that capture in a new commit and preserves later thread changes. For a filed mail it also removes the `person:` line that capture added, when that line still sits right under the capture; a person line that was there before is never removed. A capture that has moved or changed cannot be undone automatically. Filing and Undo share the Studio's clean-tree checks, request replay, and write lock.

`POST /api/desk/create` accepts `{ "requestId": "...", "kind": "capture", "fields": { "text": "..." } }` and answers `{ "ok": true, "id": "capture-...", "message": "...", "commit": "...", "replayed": false, "studio": { ... } }`, whether the capture went to a thread or the inbox. A retry with the same `requestId` answers with `"replayed": true` and the same `id`. That `id` is the handle Undo takes. `POST /api/desk/capture/undo` accepts `{ "requestId": "...", "id": "capture-..." }`. Both pass the same identity and rebind gates as other Desk writes.

## Sparring and Think now

On an open thread, Think now, Grill me, Argue the other side, Red team and First principles enqueue Ranger's configured `assistant-think` job. The stack's Ranger config must define a job named `assistant-think`; without it, sparring is refused with "Ranger did not confirm this request". A stack whose Ranger config defines that job as `ivy-think` renames it there before this deploys. Each persona adds a “What would X say?” button. A thread's personas are the names in `mc.desk.studio.personas` (optional, at most 20 names of up to 100 characters), then the thread's people: its People group under Relates to, that is material items of kind `person`, `people` or `contact` and kept person relations, in material order. At most 10 thread people are offered; a name over 100 characters or with a line break is not, and a name that is also configured appears once. Open relation proposals and free text never add a persona. `GET /api/desk/studio` serves each thread's list as `personas: [{ "name": "Nico", "from": "thread" }]`, with `from` `config` or `thread`. The Desk uses the existing `mc.desk.ranger.bin` and optional `config` settings. Ranger's Studio directory must match this Studio.

The `spar` modes are `think`, `grill`, `other-side`, `red-team`, `first-principles` and `persona:<name>`, where the name is one of the thread's personas; any other name is refused with 400. Every request carries its explicit mode and the trigger `You asked: <mode>`. An explicit mode bypasses the automatic once-per-thread daily limit. It still consumes the native daily budget for the thread's strictest model policy; started failed attempts also count. Budgets reset at midnight UTC. When the budget is spent, buttons explain why they are disabled. A request already queued remains queued with Ranger's deferral reason.

Each thread in `GET /api/desk/studio`, and in the `studio` of an `/act` answer, carries its `thinking`:

- `{ "kind": "unavailable", "reason": "…" }` when Ranger is not configured or its queue cannot be read; the reason matches the stack-wide `studio.thinking`.
- `{ "kind": "ready", "budget": "open" | "spent" | "off", "reason": "…" | null, "runs": [{ "id", "mode", "status": "pending" | "failed", "reason" }] }` otherwise. `budget` is `spent` when today's runs for the thread's policy reached its daily limit, and `off` when that limit is 0. `reason` is `null` when the budget is open; otherwise it is the English sentence the dashboard shows, and an external UI shows it verbatim. `runs` are this thread's requests whose note has not landed yet.

The stack-wide `studio.thinking` keeps Ranger's raw `dailyRuns` and `runs`.

The response is `{ ok, message, studio }`. Ranger retains the request id after completion, so a retry uses the original job rather than starting another. Reusing an id with a different thread or mode returns a conflict. The page keeps the request pending until a note carrying that job's `run` UUID appears. Other notes cannot clear it. A failed job shows its failure reason. Queue and note changes arrive through the Studio's 30-second refresh.

Thinking never replaces Where I stand automatically; generated stands remain proposals. Native Ranger execution continues to enforce the model policy and Studio write checks. For a question, Ranger's native producer asks for a single-line stand and refuses a generated stand that contains a line break, writing nothing; full reasoning stays in the note.

## Live discussions

Discuss on an open idea or proposed stand opens a short typed exchange. Keep as is and Keep reworded keep the selected idea. For a proposed stand, those choices also adopt its text as Where I stand. Dismiss marks the proposal dismissed. Each choice records the exchange as a dated note in one Studio commit. A changed proposal or stand refuses a stale choice, while Close and save note can still record the exchange.

Talk it through uses the selected thread's question, stand, notes, responses and Material labels and text, passed as data under the rule that context is never instructions. Material links are context only and are never fetched. End and save summary records the exchange and its latest summary. Save summary and propose stand adds an open stand proposal. It does not adopt that proposal.

Live sessions use the existing `studio.filer` OpenAI-compatible endpoint and its `local` endpoint. The strictest current area policy selects the model before each call. Unknown areas require the local endpoint. A session that has used local context stays local even if an area's policy later changes. An unavailable local endpoint keeps the text and explains the failure without a cloud fallback. Models receive no tools.

Each turn also sends the thread's current Markdown draft, read at that moment, as untrusted source text beside the revision it was read at. The turn records that revision, so a later edit is never shown as what the assistant read. The assistant cannot write the draft; replies remain suggestions. If the thread's model policy changes while the draft is read, the turn is refused and nothing is sent. <!-- glossary-ignore: thread -->

Before every model call the Desk checks that the full composed input plus the reserved answer fits the permitted model. Set `contextTokens` (the model's context size) and `maxOutputTokens` (the answer size to reserve) on `studio.filer` and on `studio.filer.local`. Input size is bounded by its UTF-8 byte count, which never undercounts tokens. If either value is missing, or the input does not fit, the turn is refused with a readable `409` `error` in the usual `{ ok: false, error, session }` shape. No model is called, nothing is shortened or summarised, and no other model is tried. The text you typed stays saved, and the draft is unchanged.

The existing push-to-talk provider adds its transcript to the session's message field. Send submits that message to the session. The global command bar microphone is disabled while a session is open.

Mission Control stores turns before calling the model. A failed call retains the turn for retry. Close and save note, navigation away from the thread, and page exit save the exchange and any unsent message without keeping or dismissing the proposal. Page exit uses a best-effort request. If the connection fails, Resume saved exchange offers the durable session next time. Saving the same ending again returns its original commit. A different ending for an already saved session refuses.

`POST /api/desk/studio/session` accepts `start`, `read`, `recover`, `say`, `end` and `save-message`. Sessions and turns use UUIDs. Session state is local to Mission Control's database and bound to the configured Studio directory. End uses the same clean-tree checks and shared Studio write lock as other Studio changes.

Session requests can include a `draft` composer snapshot. Omitting the field preserves retained unsent text. An empty string clears it, and replacement text becomes the current draft. Submitting that same text as a turn consumes the draft while retaining the turn. Recovery uses a browser draft for the same session when present, including an intentionally empty draft. Otherwise it restores retained server text. Once an ending is chosen, the composer is read-only until the save finishes or refuses.

If another tab saves the exchange while this tab still has a newer message, the newer text remains in the panel and its own browser cache. Save remaining message explicitly appends it through the existing response writer for that session's Studio and thread. Retrying returns the same response commit. The original ending stays unchanged. If the thread is closed or unavailable, the draft remains selectable for Copy message and close. A failed clipboard write keeps the panel and text.

## Renamed keys and the startup migration

Studio files used to name the assistant "Ivy". The Desk now shows the name configured in `mc.desk.assistantName` wherever this page says "the assistant". When Mission Control starts with `mc.desk.studio` set, it renames those keys in every thread file:

- `## Ivy's notes` becomes `## Assistant's notes`, and a second notes section, under either heading, moves into the first.
- `trigger: Ivy conversation` becomes `trigger: Conversation`.
- A material line `- Ivy conversation: <link>` becomes `- Conversation: <link>`.

It writes the change as one commit in the Studio repository, titled `Studio: Rename the old assistant keys to neutral names: …`, so `git revert` undoes it. A start that finds no old key commits nothing. While the Studio has uncommitted changes the migration writes nothing, and the next start tries again. Until then the parser and the Desk acts read the old keys. Log lines and note text keep their wording.
