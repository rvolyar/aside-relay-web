import Std

namespace Relay

inductive Status where
  | queued | sending | failed
  deriving DecidableEq, Repr

inductive Lease where
  | released | live | expired
  deriving DecidableEq, Repr

abbrev Entry := Status × Lease

def needsReview (entry : Entry) : Bool :=
  entry.1 != .queued || entry.2 == .expired

def restorePaused (paused : Bool) (entries : List Entry) : Bool :=
  paused || entries.any needsReview

def restoreEntry : Entry → Entry
  | (status, lease) =>
    (if status == .sending then .failed else status,
     if lease == .expired then .released else lease)

def canDrain (paused running : Bool) (entry : Entry) : Bool :=
  !paused && !running && entry.1 == .queued && entry.2 == .released

theorem restart_preserves_pause (entries : List Entry) :
    restorePaused true entries = true := by
  simp [restorePaused]

theorem restart_pauses_after_abandoned_edit (paused : Bool) (entries : List Entry)
    (status : Status) (h : (status, .expired) ∈ entries) :
    restorePaused paused entries = true := by
  have review : entries.any needsReview = true :=
    List.any_eq_true.mpr ⟨(status, .expired), h, by simp [needsReview]⟩
  simp [restorePaused, review]

theorem abandoned_edit_cannot_drain_after_restart (paused running : Bool)
    (entries : List Entry) (status : Status) (h : (status, .expired) ∈ entries)
    (head : Entry) :
    canDrain (restorePaused paused entries) running (restoreEntry head) = false := by
  simp [canDrain, restart_pauses_after_abandoned_edit paused entries status h]

theorem reload_keeps_live_edit_held (status : Status) (paused running : Bool) :
    canDrain paused running (restoreEntry (status, .live)) = false := by
  cases status <;> simp [canDrain, restoreEntry]

theorem interrupted_send_requires_review (entries : List Entry) (lease : Lease)
    (h : (.sending, lease) ∈ entries) :
    restorePaused false entries = true ∧ (restoreEntry (.sending, lease)).1 = .failed := by
  have review : entries.any needsReview = true :=
    List.any_eq_true.mpr ⟨(.sending, lease), h, by simp [needsReview]⟩
  simp [restorePaused, restoreEntry, review]

inductive Route where
  | known | local | native
  deriving DecidableEq, Repr

def route (known running paused : Bool) : Route :=
  if known then .known else if running && !paused then .native else .local

theorem existing_or_completed_id_never_resubmits (running paused : Bool) :
    route true running paused = .known := by
  simp [route]

theorem paused_queue_never_hands_off_new_work (known running : Bool) :
    route known running true ≠ .native := by
  decide +revert

inductive Refresh where
  | keepLocal | refreshLinked | retireLinked
  deriving DecidableEq, Repr

def reconcile (link : Option Nat) (nativeKeys : List Nat) : Refresh :=
  match link with
  | none => .keepLocal
  | some key => if nativeKeys.contains key then .refreshLinked else .retireLinked

theorem unbound_item_survives_any_snapshot (keys : List Nat) :
    reconcile none keys = .keepLocal := rfl

theorem linked_item_retires_iff_its_key_is_absent (key : Nat) (keys : List Nat) :
    reconcile (some key) keys = .retireLinked ↔ key ∉ keys := by
  by_cases member : key ∈ keys
  · simp [reconcile, member]
  · simp [reconcile, member]

inductive Observation where
  | unavailable | missing | ambiguous | unique (key : Nat)
  deriving DecidableEq, Repr

def findLink : List Observation → Option Nat
  | [] => none
  | .unique key :: _ => some key
  | .ambiguous :: _ => none
  | _ :: rest => findLink rest

inductive Submission where
  | rejected | accepted (link : Option Nat)
  deriving DecidableEq, Repr

def submission (accepted : Bool) (observations : List Observation) : Submission :=
  if accepted then .accepted (findLink observations) else .rejected

theorem confirmed_submission_never_becomes_failure (observations : List Observation) :
    submission true observations ≠ .rejected := by
  simp [submission]

theorem lost_reads_preserve_a_later_unique_candidate (key : Nat) (rest : List Observation) :
    submission true (.unavailable :: .missing :: .unique key :: rest) =
    .accepted (some key) := rfl

theorem ambiguous_read_never_binds_a_link (rest : List Observation) :
    submission true (.ambiguous :: rest) = .accepted none := rfl

#print axioms restart_preserves_pause
#print axioms restart_pauses_after_abandoned_edit
#print axioms abandoned_edit_cannot_drain_after_restart
#print axioms reload_keeps_live_edit_held
#print axioms interrupted_send_requires_review
#print axioms existing_or_completed_id_never_resubmits
#print axioms paused_queue_never_hands_off_new_work
#print axioms unbound_item_survives_any_snapshot
#print axioms linked_item_retires_iff_its_key_is_absent
#print axioms confirmed_submission_never_becomes_failure
#print axioms lost_reads_preserve_a_later_unique_candidate
#print axioms ambiguous_read_never_binds_a_link

end Relay

open Relay

private def emit (fields : List String) : IO Unit :=
  IO.println (String.intercalate "|" fields)

private def bit (value : Bool) : String :=
  if value then "1" else "0"

private def statusName : Status → String
  | .queued => "queued"
  | .sending => "sending"
  | .failed => "error"

private def leaseName : Lease → String
  | .released => "released"
  | .live => "live"
  | .expired => "expired"

private def observationName : Observation → String
  | .unavailable => "unavailable"
  | .missing => "missing"
  | .ambiguous => "ambiguous"
  | .unique key => toString key

def main : IO Unit := do
  for paused in [false, true] do
    for status in [Status.queued, .sending, .failed] do
      for headLease in [Lease.released, .live, .expired] do
        for nextLease in [Lease.released, .live, .expired] do
          let head := (status, headLease)
          let restored := restoreEntry head
          let restoredPaused := restorePaused paused [head, (.queued, nextLease)]
          emit ["restore", bit paused, statusName status, leaseName headLease,
            leaseName nextLease, bit restoredPaused, statusName restored.1,
            leaseName restored.2, bit (canDrain restoredPaused false restored)]
  for known in ["new", "pending", "receipt"] do
    for running in [false, true] do
      for paused in [false, true] do
        let result := match route (known != "new") running paused with
          | .known => "known"
          | .local => "local"
          | .native => "native"
        emit ["route", known, bit running, bit paused, result]
  for link in [none, some 1] do
    for keys in [[], [1], [2], [1, 2]] do
      for sameText in [false, true] do
        let result := match reconcile link keys with
          | .keepLocal => "local"
          | .refreshLinked => "linked"
          | .retireLinked => "retired"
        let imports := keys.filter (fun key => link != some key)
        emit ["refresh", (link.map toString).getD "", String.intercalate "," (keys.map toString),
          bit sameText, result, String.intercalate "," (imports.map toString)]
  for accepted in [false, true] do
    let observations := [Observation.unavailable, .missing, .ambiguous, .unique 1, .unique 2]
    for first in observations do
      for second in observations do
        for third in observations do
          let result := submission accepted [first, second, third]
          let state := match result with
            | .rejected => "error"
            | .accepted none => "receipt"
            | .accepted (some key) => toString key
          emit ["submit", bit accepted, observationName first, observationName second,
            observationName third, state]
