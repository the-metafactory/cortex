# Private outcome trials

Desk API 2.14 adds GET and POST `/api/desk/portfolio/outcomes` for Day Strategy.
This is a private record of what was tried against a Soma goal. Outcomes stay
provisional. Adding an outcome or recording a review leaves the goal, Balance,
schedules, plans and Wall unchanged, even when the goal itself is shared.

The endpoint requires a single stack principal, Desk and project editing.
Use the personal workspace without display credentials or query parameters.
Cortex scopes storage to the principal and catalog home. The current Soma
goal catalog must be available. Removing a goal hides its trials and reviews
until the same goal ID returns. Missing goal coverage returns HTTP 503.

GET returns a version, all visible outcomes in creation order and the last
100 visible reviews in reverse recording order. A review records the server's
Unix timestamp in milliseconds. A missing estimate is represented by
`null`. An explicit `0` records zero minutes.

## Write a trial

Send JSON with `Content-Type: application/json` and a fresh UUID in
`X-Request-Id`. Replace the sample version with the value from GET and use
a current goal ID.

```json
{
  "approved": true,
  "expectedVersion": "<version from GET>",
  "action": {
    "kind": "add",
    "outcomes": [{
      "id": "fewer-revisions",
      "goal": "G1",
      "title": "Fewer revisions",
      "criterion": "At most one revision per report",
      "trial": "Use a checklist before sending the draft",
      "provisional": true
    }]
  }
}
```

Add one or more outcomes atomically. Choose a unique lowercase slug of at
most 64 letters, digits and separating hyphens. The title allows 120
characters. The criterion and trial allow 500 each. All three require text.

## Review a trial

Use the version from the last response, a new request ID and an action
such as the following.

```json
{
  "kind": "review",
  "review": {
    "outcome": "fewer-revisions",
    "result": "mixed",
    "note": "The second report still needed two revisions.",
    "savedMinutes": null,
    "upkeepMinutes": 0
  }
}
```

Results are `helped`, `mixed` or `missed`. Notes require 1 to 1,000
characters after trimming. Each minutes field accepts an integer from 0
through 1,440 or `null`.

Successful writes include a receipt with the request ID and `replayed`.
Retry the same request with the original version and request ID after an
interrupted response. Cortex returns the current workspace and marks the
receipt as replayed, even after the review has left the visible window.
A conflicting reuse of an ID, duplicate stored slug or stale version returns
HTTP 409. Invalid actions return HTTP 400. Validation and storage failures
leave the entire batch unchanged.

Run `bun scripts/probe-portfolio-outcomes.ts` for an isolated check using
a temporary home, synthetic goals and a disposable database.
