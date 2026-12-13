# Strategic Wall catalog

The personal workspace uses `GET /api/desk/wall/v1/catalog` and `POST /api/desk/wall/v1/catalog` on Mission Control. Both require enabled Desk, the stack principal and a single principal in `mc.governance.principals`. Configure the matching local principal for loopback. The display never receives the management response. The Wall snapshot can consume `projectWallCatalog` with authority from the Cortex runtime and the current time.

## Authorize a Soma source

Set `mc.desk.soma.bin` to the Soma executable and `mc.desk.soma.catalogHome` to the absolute canonical directory of the authorized Soma home. Both settings are required. The provider has no ambient home fallback. Each principal's Threva projects persist in the MC database when the source changes. Each home has independent assignments and publication grants, even if two profiles reuse the same IDs.

Desk requests `soma goal catalog --wording --soma-home <directory>` through the version 1 contract tracked in [Soma #1359](https://github.com/the-metafactory/soma/issues/1359). [Cortex #3926](https://github.com/the-metafactory/cortex/issues/3926) tracks replacing this transitional CLI integration with the bus. Soma owns profile storage, source confinement and parsing. Desk validates the version, collection coverage, record identities, lifecycle and native edges. It treats an older executable, a failed command, a response exceeding one MiB, a three-second timeout or an invalid payload as unavailable coverage.

A ready collection can be empty. Soma reports missing or malformed collections separately. Give each mission a unique leading code such as `M1`. An uncoded starter mission makes mission coverage unavailable. Mission lifecycle is unknown. Only explicit Soma relationships establish membership.

## Edit projects and relationships

GET returns records, visible links, source coverage, private assignments, publication status, revision and an opaque version. POST a JSON payload containing `expectedVersion` from the last response and one `change`. A successful edit returns the updated catalog. On HTTP 409 reload and resolve the conflict. The version includes Soma observations, so a changed title or relationship can invalidate an outstanding edit.

| Operation | Example change |
| --- | --- |
| Create or replace a project | `{"op":"project","project":{"id":"P1","title":"Service desk","lifecycle":"active","share":[]}}` |
| Approve a release of the current Soma record | `{"op":"publish","id":"G5","share":["office"]}` |
| Confirm a contribution or annotate an existing native link | `{"op":"assign","from":"P1","to":"G5","confirmed":true,"primary":true,"weight":0.5,"share":[]}` |
| Remove a contribution or native annotation | `{"op":"remove","from":"P1","to":"G5"}` |
| Delete an unlinked project | `{"op":"delete","id":"P1"}` |

Project IDs begin with P. Project lifecycle is draft, active, paused, completed or archived. Projects can contribute to goals or missions. Only Soma can establish goal-to-mission membership. An assignment on such a link changes its metadata. This upward-only model excludes cycles. Each child can have one primary per parent kind. Removing an annotation preserves native membership. Replacing a departed native primary demotes the old assignment if the membership returns. Contributions carry optional nonnegative weights with no implied percentage.

Personal includes all authorized records. Public and Office each require explicit release of both endpoints and the link. Contribution weights stay personal. A Soma publication binds the record's ID, title and lifecycle. Changed or absent records make the grant inactive. Use an empty share list to revoke the grant even during source loss. Remove project contributions in their respective homes before deleting a project.

## Verify with a synthetic profile

With a Soma checkout containing the catalog command and its dependencies, use `bun scripts/check-wall-catalog.ts ../soma/src/cli.ts`. The probe creates an isolated profile, exercises Soma goal creation and catalog delivery through the CLI, checks the management HTTP routes and audience projections, reopens the database and disconnects and restores the source. The Cortex regression suite uses a stub executable and needs no Soma installation.

```sh
bun run test src/surface/mc/desk/__tests__/wall-catalog.test.ts
```

## Record observations and reviews

Use the same personal catalog POST and current `expectedVersion`. For example, send `{"op":"observe","id":"G1","input":{"type":"review","at":"2024-01-31T10:00:00Z"}}` as the change. GET includes append-only `history` for management. SQLite stores observations and measurement releases separately from the version 6.50 catalog registry. Each edit updates the catalog revision in the same transaction. Earlier versions can read the registry while leaving those separate tables untouched. The principal records observations against an existing source identity. These annotations leave Soma and Threva lifecycle unchanged. Project history follows the principal across homes. Archive a project with history to preserve its identity. Mission and goal history stays with its Soma home.

| Purpose | Example input |
| --- | --- |
| Set cadence and next one-off date | `{"type":"schedule","cadence":"weekly","once":"2024-03-08"}` |
| Record an actual review | `{"type":"review","at":"2024-03-09T11:00:00Z"}` |
| Record a qualitative assessment | `{"type":"assessment","status":"on-track","at":"2024-03-09T11:00:00Z"}` |
| Configure a manual goal metric | `{"type":"metric","measurement":"score","direction":"higher"}` |
| Configure a sensor and goal override | `{"type":"metric","measurement":"latency","direction":"lower","sensor":{"name":"service","freshHours":24,"overrideHours":6},"baselineAt":"2024-03-02T09:00:00Z"}` |
| Enter a manual or sensor sample | `{"type":"sample","measurement":"latency","value":12,"unit":"min","at":"2024-03-09T09:00:00Z"}` |
| Report a sensor outage | `{"type":"availability","measurement":"latency","available":false,"at":"2024-03-09T10:00:00Z"}` |
| Approve a rule | `{"type":"rule","measurement":"latency","confirmed":true,"rule":{"id":"slow","unit":"min","threshold":10,"tolerance":1,"graceHours":2,"signal":"at-risk"}}` |

All times and calendar dates use UTC. Review, availability and assessment events advance in time. Samples allow backfill with distinct timestamps. Future events are refused. Assessments accept on-track, at-risk, off-track or null to clear. A goal can have an assessment without any metric.

A schedule replaces earlier settings. Omit cadence to use quarterly for missions, monthly for goals and weekly for projects. A one-off date lasts until the next recorded review. Recurrence starts from the actual review, clamping to the last day of the target month when necessary. Without a review or one-off date there is no due date. A review becomes overdue the day after its due date.

Starting with Cortex 6.55.0 and Desk API 2.7.0, Day can request effective schedules by sending `X-Desk-Wall-Reviews: 1` on each personal catalog GET and POST. The header grants no access and leaves `version` and `expectedVersion` checks unchanged. A successful response includes one `WallReviewSchedule` per authorized record in catalog order. For example, a goal reviewed on January 31 with a pending override could return this field.

```json
{
  "reviewSchedules": [
    {"id":"G1","cadence":"monthly","lastReview":"2024-01-31T10:00:00Z","nextReview":"2099-03-01","once":"2099-03-01","overdue":false}
  ]
}
```

Cortex computes `overdue` at read time. It stays false through the due date and changes at 00:00 UTC the following day. Crossing that boundary leaves the catalog `version` unchanged. Refresh the catalog after midnight UTC even if the last version still matches.

Only a pending one-off has `once`. Its date takes precedence in `nextReview`. Recording a review consumes the one-off even before the due day. Samples and assessments leave it pending. Missing `lastReview` and `nextReview` mean no recorded review and no due date respectively. Use `coverage` to distinguish unavailable sources from empty ones. When the header is absent or the Cortex runtime predates this feature, the field is omitted. Day should treat it as unsupported and avoid reconstructing schedules from history. Display snapshots never include `reviewSchedules` or `once`. The personal display retains its existing due date projection.

Run `bun scripts/check-desk-api-export.ts` to verify the GET and POST types from an external consumer and `bun scripts/check-wall-readings.ts` to exercise the opt-in against a temporary database.

A metric belongs to one goal and one source. Reconfigure it with the same identity to change direction, baseline or freshness. Manual samples have no expiry. Sensor age can equal the effective freshness limit. An outage lasts until explicitly cleared with `available: true`. Stale and unavailable readings retain the last authorized sample and timestamp without generating a trend or signal. A configured metric without a sample reports never-measured even during an outage. The independent `available` flag reflects the latest explicit sensor report, if any.

Use `projectWallCatalog(authority, view, now, comparison)` after loading the catalog. The default `baseline` compares to the exact earlier sample at `baselineAt`. For `previous-week` or `previous-month`, count back seven days or one calendar month from the latest sample and use the latest sample at or before that boundary, less than seven or 31 days earlier respectively. Missing or incompatible units give insufficient-history. Delta is latest minus baseline in the original unit.

Only a confirmed rule can trigger. Thresholds, tolerances and samples compare as the decimal representations of their parsed JSON numbers. Equality at the boundary never triggers. For lower, the sample must exceed threshold plus tolerance. For higher, it must fall below threshold minus tolerance. Require matching units and uninterrupted evidence through the grace period. A gap exceeding freshness or an outage breaks continuity. The result names the triggering rule, condition, signal and any disagreement with a known assessment. A clear condition implies no signal. Replace a rule with a new ID or submit a confirmed null rule to clear it. Changing direction invalidates the earlier rule. No completion percentage is derived.

Observations and their derived facts are personal only. Publishing the record releases none of this history to Office or Public. The display receives only projected fields. The synthetic clock probe is `bun scripts/check-wall-readings.ts`. Regression tests live in `src/surface/mc/desk/__tests__/wall-readings.test.ts`.

To release membership alone, send `{"op":"publish-metric","id":"latency","goal":"G1","share":["office"]}`. The audience must also have an active release for that exact goal. The result contains only `{"id":"latency","goal":"G1","masked":true}`. A masked metric says nothing about availability or measurement history. An empty share list revokes membership, including during source loss.

Cortex stores these observations as principal-supplied facts. A configured sensor name identifies the reported source. The principal submits its samples and availability through the same authorized route as manual observations. Cortex neither executes a sensor command nor reads or updates Soma's native sensor or `reviewBy` through catalog v1. A rule suggestion has no authority. The stack principal must explicitly confirm the rule on the management route.

## Select the strategy for a display

The snapshot owner calls `projectWallStrategy({ authority, catalog, work, now, timeZone, selection })` in `desk/wall-strategy.ts`. The Cortex runtime supplies current display authority, the principal's catalog and work facts, one timestamp in epoch milliseconds and an IANA timezone. Omit `selection` to use the defaults. A null result denies projection. The only display choices in `wallSelection` are view, horizon, comparison and optional severity. Comparison uses the reading periods above. The selector has no access to Day, the database, credentials or source commands.

The operational provider supplies open work as `WallWorkFact[]` from `desk/wall-work.ts`. It owns safe titles, stable display IDs unique within each kind, UTC instants and publication of every field on the row. Bind native IDs to the correct source and principal before calling. Never pass a raw Day payload. Explicit release to each audience is required separately for a row, each project reference and a principal wait. Use independent audience lists even for Personal. In this example, Office sees the task title and deadline even when P1 is private. Office sees the project reference only if the catalog also releases P1 to Office. Only Personal sees the decision.

```json
{
  "kind": "task",
  "id": "task1",
  "title": "Check the service report",
  "publishedTo": ["office", "personal"],
  "projects": [{"id": "P1", "publishedTo": ["office", "personal"]}],
  "due": "2024-03-03T11:00:00Z",
  "wait": {"principal": true, "attentionKey": "review:1", "publishedTo": ["personal"]}
}
```

The catalog applies its own release rules first. Work resolves only against released project IDs. A missing or concealed reference leaves the work unlinked. First released occurrence wins per kind and ID. Different kinds of work can share an ID. Needs you is independent of the strategic filter. Merge these explicit waits with operational decisions by exact, case-sensitive attention key. An overdue task, blocked activity, metric warning or title match never establishes a decision.

| View | Selection |
| --- | --- |
| `portfolio` (default) | Active catalog records and missions with unknown lifecycle. Keep work and only its in-scope links. |
| `current` | Work in the horizon and its explicitly linked projects and ancestors. Include unlinked work. |
| `exceptions` | Matching reasons across the released catalog and open work, with their subjects and ancestors. |

Now (`now`) includes explicitly active work and intervals containing the current instant. Intervals include start and exclude end. A start alone is a point event. Calendar horizons also include active work, intervals overlapping the range, and deadlines in the range. Today (`today`, default) is the local calendar day, `this-week` runs Monday through Sunday, and `next-30-days` includes today and the following 29 local dates. These boundaries follow daylight saving changes. Reviews retain the catalog's UTC schedule. An open deadline strictly before now is missed. Overdue alone does not mean active. Use Exceptions to see older deadlines outside the horizon.

Exceptions rank critical (missed deadline or off-track), warning (blocked, overdue review, worsening or at-risk), attention (explicit neglect, stale, unavailable, never measured or assessment disagreement) and informational (project without a visible parent). Filter with the exact lowercase severity. The provider owns blocked and neglected evidence. A rule signal references the confirmed rule. A sensor outage can coexist with a missing first sample. A masked metric and a qualitative goal without a configured metric imply no reading exception. Source coverage reports collection failures independently.

Each rollup counts distinct descendant goals, projects and work, even across multiple paths. The global totals count each selected record once. Primary links appear first. Only released explicit direct weights enter the sum. Zero counts, omitted weights have no default, and an overflowing sum is null. No weight is propagated through ancestors or converted to progress.

Use `bun scripts/check-wall-strategy.ts` to compare Public, Office and Personal with a synthetic catalog and fixed clock. The probe compares UTC with Zurich over a daylight saving transition and checks hidden work, a shared project, masked readings and disagreement. The focused test command is `bun run test src/surface/mc/desk/__tests__/wall-`.

## Private strategic hierarchy

On a personal workspace GET, send `X-Desk-Portfolio: 1` to request
`portfolio` alongside the existing catalog. This can be combined with
`X-Desk-Wall-Reviews: 1`. Omission means the extension was not requested
or is unsupported. POST responses and display snapshots omit this field.

The configured Soma command reads `goal projects --wording --soma-home`
with the same explicit home and output bounds as the goals catalog. A
ready response carries projects with a single primary parent, additional
contributions and effective goals. Only the primary parent passes goals
down. A missing source, malformed hierarchy, unknown goal or ID collision
with a Desk project yields unavailable status and an empty list. A valid
empty file with a version and an empty project array yields ready status.
The goals and projects commands run in parallel. This read supplies no
work totals.

Keep the hierarchy separate from Desk-owned project records. The existing
catalog version covers Desk edits only. Never use it to authorize a
strategic edit. No project or sharing change follows from this read.

## Approved project changes

The existing home setting grants read access. To allow approved changes,
configure `mc.desk.soma.projectEdits` as true, use an absolute Soma binary
and provide a canonical catalog home. Use a Soma version with
`goal project-edit`. Keep these requests on the trusted personal workspace.

An opted-in GET now returns `portfolio.editor.revision` when editing is
available, including for a missing file with a valid goal source. An
unavailable source grants no write capability. Use the legacy catalog for
existing Desk records only. New project IDs belong to the strategic editor
while it is enabled. Existing Desk projects are never imported or overwritten.

Show the proposed changes before sending a confirmed
`POST /api/desk/portfolio/projects`. Include a fresh UUID in `X-Request-Id`,
`expectedRevision`, `confirmed: true` and the editable project fields in
the JSON request. Omit computed effective goals. When the reader reports
`requiresUpgrade: 1`, require separate consent before sending
`upgradeFrom: 1`. The upgraded file requires a reader supporting storage
version 2. Reading never upgrades a file.

Keep the same request ID and payload for an exact retry. A successful
response contains an applied or replayed receipt. Refresh the catalog after
submission. A 409 requires reviewing the latest catalog. A 503 can mean the response
was lost after a write, so check the current state before retrying. The edit
does not publish projects to displays or alter scheduling policy.

## Private work discovery

Desk API 2.10 adds an optional discovery view for the stack principal.
With project edits enabled and a valid strategic editor, send both
`X-Desk-Portfolio: 1` and `X-Desk-Discovery: 1` on a catalog GET. This
reads saved discovery state without contacting GitHub. Missing
`portfolio.discovery` means the feature is unavailable. A null
`portfolio.work` means no authorized observation exists. Each observed
source lists its last successful reading, coverage and continuation status.

Send an approved `POST /api/desk/portfolio/discovery` with a UUID
`X-Request-Id` and a JSON request containing `approved: true`,
`expectedVersion` from `portfolio.discovery.version` and one `action`.
The request ID binds the complete operation. Retry with the same ID and
payload to receive the original receipt time and the current authorized
view. A changed payload or a stale version requires a fresh review.

| Action kind | Fields and behavior |
| --- | --- |
| `refresh` | Select up to four ticked GitHub `repositories` by exact forge ref and set `desk` to include configured local Balance tasks. Set `more: true` and `desk: false` to continue repositories with `canContinue`. Refresh replaces only selected sources. A failed read leaves the prior observation intact. |
| `rule` | Set `enabled` to add or remove a confirmed `rule` with a `source`, strategic `project` ID and optional filters. |
| `override` | For one `work` ID and `project`, set `mode` to `include`, `exclude` or `clear`. Overrides take precedence over rules. |
| `review` | Choose a suggestion `id` and a `decision` of `accept` or `reject`. Include `project` only when accepting an assignment. An accepted assignment records an inclusion. Structural decisions remain in the private review history for separate action in Soma. |

Each GitHub page reads up to 100 issues in creation order using existing
GitHub access. The reader uses issue numbers, titles, state, same-repository
parent relationships and up to 100 labels per issue. A `map` filter names
an ancestor issue number. A `label` filter matches exactly. A `pathPrefix`
matches complete directory segments from explicit `path:relative/path` labels
or a Desk task's area and project titles. No files or issue bodies are read.
Filters on one rule all apply. Matches across rules can share a work item.

Coverage stays partial while pages remain or metadata is incomplete.
A slash in a Balance title preserves the unambiguous ancestor prefix
and marks the source partial. Each complete source can still report
stale matches independently.
Finish paging before treating totals as complete. Stale suggestions
identify a rule target with no current matches in that source. An unticked
repository disappears from the view, including its decisions. Discovery
does not grant display access, modify strategic records or schedule work.

Use `bun scripts/probe-portfolio-discovery.ts` for a synthetic HTTP
check with an isolated home and a stand-in forge.

## Private Portfolio health and comparisons

Include `X-Desk-Health: 1` with both Portfolio and Discovery opt-ins to
read `portfolio.health`. Values `7` and `30` select a different interval in
UTC days. Read the discovery version with the same opt-ins before submitting
an action. Health is available only to the principal in the Day workspace
when strategic project editing is enabled.

A confirmed discovery request with the health header records one snapshot
and event. Use the action `{ kind: "health", preference }` to set a project's
evidence and thresholds. Set `project` to its ID. Enter `lastActivityAt` and
`milestoneDueAt` in epoch milliseconds and `blockers` as a count. Use null
for missing inputs. Set `thresholds.minimumProgress` and
`thresholds.minimumGoalShare` to fractions between zero and one. Set
`maxIdleDays`, `maxBlockers` and `graceDays` to nonnegative whole numbers.

The current reading shows the evidence and threshold behind each signal.
An overdue milestone beyond its grace period takes precedence, followed by
other risks, missing evidence and finally on-track status. A project without
a preference has unknown health. Goal share measures effective goals with
no active warnings. Every linked goal needs fresh measurements with matching
approved rules. Missing evidence makes that share unknown.

Rollups count each distinct work item once per project, goal or mission.
Unobserved or incomplete sources leave rollups unavailable. Changes to direct
work membership, canonical parent, additional contributions or effective goals
appear on the next approved capture. Reads and retries never append history.
The last 90 captures retain their original evidence and preferences. Changes
in source authorization or publication scope suppress incompatible history
before replay. Comparisons use the last captures on the latest observed UTC
day and the selected prior day. A missing comparison day leaves the result
null. Progress deltas are differences in fractions.

Health history lives in a separate table under the same private scope.
Each capture commits with its discovery revision and receipt. The preceding
release can still read its discovery records after rollback. Adding private projects
preserves earlier observations for projects that remain visible.

Use `bun scripts/probe-portfolio-health.ts` to exercise a two-day comparison,
restart, release revocation and display denial in an isolated home.

## Approve Portfolio fields for one display audience

Add `X-Desk-Releases: 1` to the private Day discovery and health request
(`X-Desk-Portfolio: 1`, `X-Desk-Discovery: 1`, `X-Desk-Health: 1`, `7` or `30`).
The discovery response includes `releases`. The same opt-in headers on an
approved discovery POST enable a release action. Use the current discovery
version and a fresh request UUID. For example, a public title alone uses

```json
{"kind":"release","project":"Pdemo","audience":"public","fields":["title"],"work":[]}
```

Each action replaces the grant for that project and audience. Empty fields
and work revoke it. A grant requires `title`. Add `progress` for counts and a
completion fraction, then optionally `health` for status and coarse reasons
or `trend` for comparisons. Select exact confirmed work IDs for participation.
A separate `attention` grant permits outstanding minutes from the latest
approved readings for selected work under an active plan allocation.
An absent field means withheld. A null reading means unknown.

Grant each canonical ancestor the corresponding fields. A changed title
or parent invalidates that grant. Source access, membership and approved
additional contributions are checked again before counting distinct work.
Health excludes goal evidence and raw measurements. Comparisons use only
trend-approved work. A matching release and work set must have a sample
on the exact UTC day 1, 7 or 30 days ago. Relevant releases and approved
source refreshes capture samples. Reads never capture them.

Audience grants and trend samples live in a separate table under the same
private scope as discovery. A change commits with its discovery revision
and receipt. Rolling back to an earlier version leaves the discovery
records readable.

Use `X-Desk-Portfolio: 1` on Wall snapshot GETs and append `portfolio=1`
to the changes socket query alongside existing view filters. The optional
`portfolio` response contains only audience-approved projects. Costs,
work IDs, plan targets and undisclosed counts stay private.

Use `bun scripts/probe-portfolio-display.ts` for a paired-display check
with synthetic grants, hidden work, outstanding minutes and revocation.
