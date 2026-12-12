# Placement and recovery

Cortex v6.48.0 is the first release with `GET /api/desk/placement` (Desk API 2.4.0). Import the `PlacementSnapshot` type from `@the-metafactory/cortex/desk-api`. Check the payload version, currently 1. Only the local stack principal can read this resource. Keep snapshots in memory and discard them on loss of access.

Read placement alongside [Live work v1](live-work-compatibility.md). The two responses have independent coverage. If the route is missing, a read fails or the version is unknown, keep existing cards usable and treat placement as unavailable. Only a fresh `ready` reading with zero observations means there are no placements. Refresh both resources on reconnect, on the [Live work signal](live-work-signal.md) and during visible polling. A signal carries no evidence of progress or success.

Placement reuses the optional loopback [Ranger display source](live-work-ranger.md). Each authorized read can refresh the same Ranger endpoint. Concurrent reads share one in-flight request. Myelin remains the primary bus.

## Reading an observation

Preserve Desk order. Join a Ranger observation only when both opaque keys, `runId` and `sessionId`, match Live work. A refusal before admission stands alone. When Ranger reserves a job and then confirms it never sent it, the refusal retains the assignment identity. Use the shared attention key to count a principal wait once. Placement trouble alone never asks for principal input. Keep opaque keys out of display and persistent storage.

An assignment records a decision. Live work supplies activity. A disconnect leaves the outcome uncertain. A validated receipt can still await adoption or verification. Only verified evidence on the adopted revision establishes success. A cancellation leaves remote cleanup unknown until confirmed separately.

Show only released aliases and reasons. A missing alias, slot, sample or cleanup result means unknown. Sample ages are in milliseconds at the snapshot's observation time. Advance age by elapsed time and drop a reading at its validity deadline. Deadlines and budget resets use Unix milliseconds. Budget amounts describe a project period. Never attribute them to a job or show expired amounts.

The [synthetic Ranger input](../../src/surface/mc/__tests__/fixtures/ranger-placement-v1.json) and [projection tests](../../src/surface/mc/__tests__/desk-ranger-placement.test.ts) exercise assignment, refusal, disconnection, recovery, cancellation and verification with a fixed clock.
