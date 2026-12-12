# Operational panels on Wall

A [paired display](../wall-displays.md) with a current Personal lease receives four panels through the Wall v1 snapshot. Public and Office receive empty panels with withheld coverage. Their requests skip all personal readers. Publishing a project to a shared audience does not publish its work or sessions.

## What appears

- **Needs you** shows Desk decisions, escalations, questions, stopped work, handoffs, active Studio threads awaiting a response and runs explicitly waiting on the principal. A Desk item wins over a run with its exact attention key or its Day queue key. Thread keys use the Day queue form. Unkeyed waits stay separate, even with identical titles.
- **Now** follows a manual choice from the stored Balance plan or the Day recommendation for the current calendar gap. An unavailable choice stays empty. An unverified recommendation signals missing calendar evidence.
- **Coming up** lists ongoing and future timed meetings in Desk's calendar window, followed by open tasks from the plan. Dates on tasks are local calendar dates. The strategy selector treats a dated task as due at the end of that date in the Cortex runtime time zone. This is the time zone returned in the strategy snapshot, independent of the display browser’s time zone.
- **Live work** retains the released run hierarchy, spotlight, opaque identifiers for pinning, criteria, evidence summaries and per-source coverage. Ranger placement has its own coverage and can survive a Live work outage. Expired budget observations omit amounts.

Display reads use the persisted plan and fresh calendar readings already cached by Day. They never refresh Day command sources, poll the Balance connection, run handoff workers or wake deferred items. Open Day to refresh the underlying readings. If the Balance connection is configured its unpolled overlay makes My day coverage partial. Missing or expired calendar readings mark calendar coverage unavailable. Some calendars can provide meeting titles without verifying availability. Clients should check coverage before declaring time free. A failed or slow attention provider leaves cached meetings and calendar coverage available. Cortex checks placement budget and target expiry again after catalog reads finish. Reads share a five-second deadline and stop waiting when display authority is cancelled.

A [verification release](../desk-live-work-progress.md) for this principal can supply a GitHub issue or pull request destination. Wall accepts only canonical HTTPS destinations on github.com with an exact issue or pull request path. Only verified Live work evidence carries review links. Meetings, tasks and attention entries use local details. Session URLs and raw Day links never pass through. Open released destinations separately with opener and referrer isolation. Use local details when a destination is absent.

## Link work to projects

Set `wall.workProjects` in Mission Control configuration and restart Cortex. Each entry explicitly links one native identity to a [catalog project](../desk-wall-catalog.md). Use a Balance task ID for a task, the Desk event key for a meeting or the released Live work project ID for a run. The latter applies to every run carrying that exact ID. Repeat an entry with another project to link more than one. Keep the configuration private.

```yaml
wall:
  port: 8768
  workProjects:
    - kind: task
      id: task-example
      project: Pexample
    - kind: meeting
      id: "cal:example:meeting-1"
      project: Pexample
    - kind: run
      id: released-project-example
      project: Pexample
```

The selector requires both an exact mapping and a visible project. Source names, titles, branches and matching labels create no links. Without a mapping the work remains visible and unlinked. The snapshot does not return the mapping table or native task and meeting IDs.

Run `bun run test src/surface/mc/desk/__tests__/wall-operational.test.ts` for synthetic coverage of authority, evidence, data loss and read-only behavior.
