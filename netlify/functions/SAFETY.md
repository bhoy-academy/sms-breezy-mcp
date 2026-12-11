# Rules the daily run must follow

These are enforced in `mcp.mts` by `TERMINAL_STAGES` and `DECISION_STAGES`, and
repeated here so the reasoning survives.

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

## Never move anyone to Hired

Hiring is decided by the team in the candidate review meeting, with Ken in the
room. No score makes that decision.

This is enforced twice. `Candidate Review` is in `DECISION_STAGES`, so anyone
sitting there is reported as `decide` and never appears in `ready_to_advance`.
And `breezy_move_candidate` refuses a `stage_id` of `hired` outright, whatever
the candidate scored and whatever stage they are coming from, so a later change
to the pipeline cannot open a new route to it.

Added 11 Dec 2026, after the review queue was found offering to advance two real
candidates out of Candidate Review, one at 75% and one at 100%. The next stage
after Candidate Review is Hired, so a scheduled daily run would have hired both
of them without a meeting ever happening.
