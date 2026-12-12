# Desk Live work progress

A trusted in-process Live work provider may attach a structured progress claim to
an attempt observation. A claim carries criterion IDs, states and references to
released labels and independent verification records. It can also reference a
released activity summary and an authorized session destination. Codex, Claude,
and Soma session providers pass these references in the observation's
`progress` field. The adapter resolves the native run and session IDs through
the installation's Live work identity key before consulting release policy.

Mission Control accepts the stack's release policy through
`StartMissionControlOptions.releaseLiveWorkProgress`. Its lookups receive the
principal, source, opaque attempt ID and current session ID. Criterion lookups
also receive the criterion ID. A verifier resolves a reference against its own
records and returns the record's identity and verdict. It must construct those
fields from the independently verified record. A reference supplied by the
reporter conveys no authorization.

A verdict must match that exact principal, source, attempt, session and
criterion. Desk publishes a pending criterion when it cannot verify a pass or
failure. Dropped and deferred remain separate states. When a list contains an
unreleased label or duplicate criterion ID, Desk omits the list. The parent
criterion list only describes the parent attempt.

The policy releases display text and chooses destinations eligible for the
principal. The adapter also checks the Desk destination allowlist. An invalid
destination is omitted while a valid evidence summary remains visible. The
structured ingress accepts references for activity, evidence and session
navigation. Raw text and links accompanying those references are discarded.

Session providers must send a new attempt revision when claim references change.
Policy grants may change independently of the attempt revision. Observations with no
criteria produce no measured progress. A stack needs a producer and a release
policy before it can show independently verified progress.

When a grant changes, the stack calls `projection.invalidateProgress()` for the
affected principal to refresh cached releases and notify subscribers. Updates and
authorized reads also consult the current policy. The projection keeps validated
references at the canonical attempt revision. A replay cannot restore a revoked
release. If policy lookup fails, Desk shows lifecycle facts and suppresses
structured progress, activity, and navigation until the policy responds again.
Existing inputs that arrive as trusted, already released run snapshots retain
their existing semantics. The stack owns authorization of those inputs.
