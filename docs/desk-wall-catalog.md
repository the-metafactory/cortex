# Strategic Wall catalog

The personal workspace uses `GET /api/desk/wall/v1/catalog` and `POST /api/desk/wall/v1/catalog` on Mission Control. Both require enabled Desk, the stack principal and a single owner in `mc.governance.principals`. Configure the matching local principal for loopback. The display never receives the management response. The Wall snapshot can consume `projectWallCatalog` with server authority and the current time.

## Authorize a Soma source

Set `mc.desk.soma.catalogHome` to the absolute canonical directory of the authorized Soma home. The provider has no ambient home fallback. Redirected directories and symbolic links to files fail closed. One principal's Threva projects persist in the MC database when the source changes. Each home has independent assignments and publication grants, even if two profiles reuse the same IDs.

The provider follows Soma's `src/home/soma-home.ts` and `src/goal-records.ts` formats.

- In `profile/purpose.md`, use `## Missions` and a unique leading code on every mission bullet, for example `- M1: Improve service`. The provider accepts the legacy `telos.md` filename and `## Goals` heading. Soma supplies no mission lifecycle, so these records carry `unknown`.
- In `profile/goals/G<n>.md`, the filename and frontmatter ID must match. Desk reads the status, first nonblank wording line and explicit `supports` codes. It omits the private body, sensor and commands.
- A present empty mission section or empty goals directory is ready. A missing source, malformed record, duplicate code or uncoded starter mission makes that collection unavailable. This is stricter than a profile load that can skip records with warnings. No mission IDs are derived from titles or list position.

## Edit projects and relationships

GET returns records, visible links, source coverage, private assignments, publication status, revision and an opaque version. POST a JSON body containing `expectedVersion` from the last response and one `change`. A successful edit returns the updated catalog. On HTTP 409 reload and resolve the conflict. The version includes Soma observations, so a changed title or relationship can invalidate an outstanding edit.

| Operation | Example change |
| --- | --- |
| Create or replace a project | `{"op":"project","project":{"id":"P1","title":"Service desk","lifecycle":"active","share":[]}}` |
| Approve a release of the current Soma record | `{"op":"publish","id":"G5","share":["office"]}` |
| Confirm a contribution or annotate an existing native link | `{"op":"assign","from":"P1","to":"G5","confirmed":true,"primary":true,"weight":0.5,"share":[]}` |
| Remove a contribution or native annotation | `{"op":"remove","from":"P1","to":"G5"}` |
| Delete an unlinked project | `{"op":"delete","id":"P1"}` |

Project IDs begin with P. Project lifecycle is draft, active, paused, completed or archived. Projects can contribute to goals or missions. Only Soma can establish goal-to-mission membership. An assignment on such a link changes its metadata. This upward-only model excludes cycles. Each child can have one primary per parent kind. Removing an annotation preserves native membership. Replacing a departed native primary demotes the old assignment if the membership returns. Contributions carry optional nonnegative weights with no implied percentage.

Personal includes all authorized records. Public and Office each require explicit release of both endpoints and the link. Contribution weights stay personal. A Soma publication binds the record's ID, title and lifecycle. Changed or absent records make the grant inactive. Use an empty share list to revoke the grant even during source loss. Remove project contributions in their respective homes before deleting a project.

## Verify with synthetic data

Run `bun scripts/check-wall-catalog.ts ../soma/src/cli.ts` with a Soma checkout and dependencies. The probe creates an isolated profile, exercises Soma goal creation, listing and profile loading, checks the management HTTP routes and audience projections, reopens the database and disconnects and restores the source. The regression suite runs with `bun run test src/surface/mc/desk/__tests__/wall-catalog.test.ts`.
