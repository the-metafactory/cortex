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
