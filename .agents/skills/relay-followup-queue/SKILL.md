---
name: relay-followup-queue
description: Use when changing how Aside Relay restores, routes, or reconciles queued follow-ups, or when investigating a lost or repeated follow-up.
---

# Relay follow-up queue

With Relay's Python dependencies installed, run this command at the repo root.

```sh
python3 formal/check_followups.py
```

The check requires Lean 4.36.0, pinned in `formal/lean-toolchain`. If you use Elan, the runner invokes Lean from that directory. To use a standalone installation, set `LEAN` to its `lean` binary.

Lean checks the invariants in `formal/FollowupQueue.lean` and generates 332 cases. The Python runner applies those cases to real Relay code, using temporary queue files and stubbed Aside calls. The backend tests in `tests/backend/test_queue_regressions.py` also exercise the pause race with a controlled async schedule.

## What to recheck after changes

| Code | Property and consequence |
| --- | --- |
| `FollowupQueue._load` and `_drain_one` in `followups.py` | Reload keeps live edit leases. An expired edit or an interrupted send pauses automatic local delivery until the user reviews the queue. |
| `FollowupQueue.enqueue` in `followups.py` | A pause at reservation time keeps new work in Relay. An existing ID or retained receipt prevents the same ID from being submitted again. |
| `FollowupQueue._sync_native` in `followups.py` | A snapshot can update a linked item by key and retire it when that key disappears. A local item survives even if an unrelated native item has the same text. |
| `NativeQueue._enqueue_prompt` and `FollowupQueue._submit_native` | After Aside reports acceptance, a failed identity lookup cannot turn the message into a failed submission. If the native link cannot be found, Relay retains a receipt for the original ID. |

For a mismatch, read the printed input and compare the production decision with the modeled decision. If a change is intentional, update the corresponding Lean definition, theorem, and Python coverage together. Run the checker against a scratch copy with the relevant guard removed to confirm it still catches a regression.

Last checked against product commit `4dc76c76cda418672ac835fef9edce3d5a531c75`. Move this reference forward after checking any changes to the covered code. The same checker found 40 mismatches against the preceding implementation across all four areas.

The proof covers the modeled decisions. The conformance run covers 54 saved queue states, 12 routing cases, 16 reconciliation cases, and 250 native submission cases. The model assumes a valid queue file, an unambiguous native key when one is linked, and an observed acceptance result. The Python runner uses at most three variable poll results and two empty polls per submission. The receipt rule applies while the request ID remains among the last 256 retained IDs. The proof does not establish delivery across an unacknowledged daemon failure, verify the browser or daemon, or cover all async schedules.
