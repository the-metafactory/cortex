# Desk Live work session providers

A Cortex runtime can register a trusted provider for each authorized principal
and session source (Codex, Claude or Soma). A ready reading contains the full
set of observations currently released by that provider. An empty ready
reading means the provider is available and has no released work. An omitted
attempt loses its release immediately.

Each observation has a stable source attempt ID, a current session ID, and a
nonnegative integer revision. The revision orders both lifecycle facts and
metadata authorization. Advance it for any change, including a handover, an
updated parent link, or withdrawal of an individual title or activity field.
A currently released observation can be repeated at the same revision with
identical released facts. Releasing an attempt again after omission or outage
requires a revision higher than the last accepted revision. A stale revision,
a conflicting repeat, or a change to a confirmed terminal outcome makes the
source unavailable and clears its released details. A retry has a new attempt
ID. Cortex expires working evidence and completed outcomes independently of
provider updates.

An unavailable reading can explicitly continue authorization for confirmed
terminal outcomes by naming their source attempt IDs. Cortex accepts this
list only on an explicit unavailable reading with valid, distinct IDs and no
observations. It keeps only the minimal outcome and identity until expiry.
Other session metadata is withdrawn during an outage.
