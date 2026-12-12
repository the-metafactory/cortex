# Ranger Live work input v1

Mission Control reads `GET /api/state` from the configured loopback Ranger for the stack's local principal. A version-capable Ranger supplies `liveWorkVersion: 1`, `generatedAt` in UTC ISO 8601, `refreshError: null` on success, and the `current` and `needsYou` arrays. The response body is limited to 4 MiB for Live work. A fresh generation may be empty. An older endpoint, stale generation, refresh error or incomplete attempt data makes this source unavailable in Live work.

Each entry supplies an `attemptId` and a `sessionId`. Both use 1 to 128 ASCII letters, digits, hyphens or underscores, starting with a letter or digit. An attempt ID persists across reconnects and session handovers, and a retry gets a new attempt ID. The session ID explicitly identifies the current session. Cortex releases separate, installation-scoped opaque IDs.

A working `current` entry has status `claimed` or `running` and a UTC ISO 8601 `lastEvidenceAt` from activity on that attempt. The generation timestamp measures the freshness of the reading. It cannot renew an attempt. An explicit `stale: true` makes a working observation dormant. A waiting entry includes `waitingOn` of `principal` or `other` and may omit `lastEvidenceAt`.

Only principal waits appear in `needsYou`, where the supported statuses are `parked`, `failed` and `awaiting-merge`. Dependencies belong in `current` with `waitingOn: "other"`. If an `awaiting-merge` row appears in both arrays, both observations must name the same attempt, session, repository and node, and explicitly say `waitingOn: "principal"`. Cortex releases one wait with the existing Desk attention key when the repository and node can form that key. The separate Desk card carries the source link.

The projection allows Ranger's implement phases `implement`, `review`, `awaiting-review`, `awaiting-merge` and `close`. It carries a GitHub pull request number only when the numeric `prNumber` and the matching `prLabel` are both present. It omits titles, stop details, source URLs, and other free text.

While healthy, the same `generatedAt` is accepted only with identical released observations. During that Mission Control process, recovery after a lost or invalid reading requires a new generation. After a process restart, the first fresh generation establishes the watermark again. The installation-scoped identities persist. The HTTP fixture in `desk-live-work-ranger.test.ts` exercises the real Mission Control route against a synthetic Ranger endpoint.
