# Rules the daily run must follow

These are enforced in `mcp.mts` by `TERMINAL_STAGES`, and repeated here so the
reasoning survives.

## Never move anyone out of a terminal stage

`Hired`, `Disqualified` and `Holding` are end states. A candidate sitting in one
of them may still carry an old rating from when they were being considered, so a
naive "score is 75, advance them" rule would drag hired and rejected people back
into the pipeline.

The review queue marks these as `skip` and never proposes a move.

Holding is included deliberately. Coming back out of Holding is a decision the
team makes together at the Monday review, not something a score should trigger
on its own.

## Never disqualify

Below the bar means Holding. Disqualified is only ever set by a person.

## Only move on a fresh rating

A candidate with `scored_count` of zero is never moved, whatever stage they are
in. No rating means nobody has interviewed them yet.
