# Private Portfolio plans

Desk API 2.12 adds GET and POST `/api/desk/portfolio/plan` for a single
stack principal with project edits enabled. Use `PortfolioPlanResponse`
and `PortfolioPlanRequest`. Start with GET. POST JSON with the returned
`expectedVersion` and a fresh UUID in `X-Request-Id`. Reload on conflict.
Only `approve` and `observe` write. Both require `approved: true`. Repeating
the exact operation and ID returns the original receipt and current view.
Comparing a scenario leaves the approved plan, receipts and Balance unchanged.

Periods use half-open Unix millisecond intervals. Nest more specific horizons
inside broader ones. Siblings cannot overlap. Review dates mark prompts.
Project allocations target a fraction in basis points of a chosen measure
among the allocated projects for that period. The optional area ID must
exist in the weekly Balance review. Area shares come from that review.
Planning never converts Balance points into minutes or money.

Record observations against the private discovery work ID and give every
event a stable unique ID. Time, outcomes and minor currency units accumulate.
Attention is outstanding minutes at the latest reading per work item.
A shared event contributes once to the union and once to each applicable
project, including its ancestors. Project shares can therefore overlap.
Unmeasured dimensions, mixed currency totals and shares with no denominator
stay unknown. Drift is actual minus target. Alerts apply beyond the configured
absolute deviation. Budget thresholds are inclusive.

Only the approved plan can produce a private Ranger handoff. Each entry
names the measure used for its target and observed shares. Incomplete
discovery or changed project membership suppresses export. The most specific
active period sets priority for each project. All applicable limits and
protected windows remain in effect in the preview. The snapshot expires
within one minute or at the next window boundary. Approval never enables
scheduling, spends funds, or writes policy. Use `bun scripts/probe-portfolio-plan.ts`
for a disposable local HTTP example.

The workspace shows the latest 1,024 receipts. Replaying an older request
uses one visible slot. Earlier receipts, approval identity and observation
evidence remain available for replay and comparison.
