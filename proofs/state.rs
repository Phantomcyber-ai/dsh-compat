// Verus proof: finite state machines in dsh-compat.
//   A. clientBridge winner order (lib/local.cjs `clientBridge`, lib/client-helpers.js `compatClientBridge`)
//   B. registerSlotsSafe index-based advancement (post-fix: index-based, NOT indexOf(name))
//   C. writeReport per-record owner attribution + last-write-wins bucket merge (lib/local.cjs `writeReport`)
// All three are integer/state-machine abstractions with unbounded inputs.

use vstd::prelude::*;

verus! {

/* ---------- A. clientBridge winner order ---------- */

spec fn order(w: nat) -> Seq<nat> {
    if w == 2 { seq![2nat, 1, 3] }
    else if w == 3 { seq![3nat, 1, 2] }
    else { seq![1nat, 2, 3] }
}

spec fn in_tiers(t: nat) -> bool { 1 <= t <= 3 }

// Exact 3-tier loop unrolled (equivalent to `for i in 0..3` in clientBridge).
spec fn step(w: nat, ok: Seq<bool>) -> nat {
    if ok.len() > 0 && ok[0] { order(w)[0] }
    else if ok.len() > 1 && ok[1] { order(w)[1] }
    else if ok.len() > 2 && ok[2] { order(w)[2] }
    else { w }
}

spec fn run(w: nat, rounds: Seq<Seq<bool>>, i: int) -> nat
    decreases rounds.len() - i,
{
    if i >= rounds.len() { w }
    else { run(step(w, rounds[i]), rounds, i + 1) }
}

spec fn notifies(w: nat, rounds: Seq<Seq<bool>>, i: int) -> nat
    decreases rounds.len() - i,
{
    if i >= rounds.len() { 0 }
    else {
        let nw = step(w, rounds[i]);
        (if nw != w { 1nat } else { 0nat }) + notifies(nw, rounds, i + 1)
    }
}

/// T1: order(w) always contains exactly 3 entries, all valid tier numbers.
proof fn order_len_and_range(w: nat)
    ensures
        order(w).len() == 3,
        forall|i: int| 0 <= i < 3 ==> in_tiers(order(w)[i]),
{
    assert(order(w).len() == 3);
}

/// T2: order(w) has no duplicate tier (a call never retries the same tier in one round).
proof fn order_no_duplicates(w: nat)
    ensures
        order(w)[0] != order(w)[1] && order(w)[1] != order(w)[2] && order(w)[0] != order(w)[2],
{
}

/// T3: after a success, the winning tier is first on the next call (sticky winner).
proof fn winner_first(w: nat)
    requires
        in_tiers(w),
    ensures
        order(w)[0] == w,
{
}

/// T4: first successful tier in a round becomes the winner.
proof fn step_first_success_wins(w: nat, ok: Seq<bool>)
    requires
        ok.len() == 3,
        exists|i: int| 0 <= i < 3 && ok[i] && forall|j: int| 0 <= j < i ==> !ok[j],
    ensures
        in_tiers(step(w, ok)),
{
    if ok[0] {
    } else if ok[1] {
    } else if ok[2] {
    }
}

/// T5: all tiers failing leaves the winner unchanged (no false tier recorded).
proof fn step_all_fail_keeps_winner(w: nat, ok: Seq<bool>)
    requires
        ok.len() == 3,
        forall|i: int| 0 <= i < 3 ==> !ok[i],
    ensures
        step(w, ok) == w,
{
}

/// T6: every round produces a valid winner or keeps none (0).
proof fn step_winner_bounded(w: nat, ok: Seq<bool>)
    requires
        w <= 3,
        ok.len() == 3,
    ensures
        step(w, ok) <= 3,
{
    if ok[0] {
    } else if ok[1] {
    } else if ok[2] {
    }
}

/// T7: arbitrary finite sequence of rounds never leaves the winner domain.
proof fn run_winner_bounded(w: nat, rounds: Seq<Seq<bool>>, i: int)
    requires
        w <= 3,
        forall|k: int| 0 <= k < rounds.len() ==> rounds[k].len() == 3,
        0 <= i <= rounds.len(),
    ensures
        run(w, rounds, i) <= 3,
    decreases rounds.len() - i,
{
    if i < rounds.len() {
        assert(step(w, rounds[i]) <= 3);
        run_winner_bounded(step(w, rounds[i]), rounds, i + 1);
    }
}

/// T8: onTier fires at most once per round (notification count bounded by rounds).
proof fn notify_count_bounded(w: nat, rounds: Seq<Seq<bool>>, i: int)
    requires
        w <= 3,
        forall|k: int| 0 <= k < rounds.len() ==> rounds[k].len() == 3,
        0 <= i <= rounds.len(),
    ensures
        notifies(w, rounds, i) <= rounds.len() - i,
    decreases rounds.len() - i,
{
    if i < rounds.len() {
        assert(step(w, rounds[i]) <= 3);
        notify_count_bounded(step(w, rounds[i]), rounds, i + 1);
    }
}

/// T9: once a winner exists, it always stays first in the retry order.
proof fn run_winner_stays_first(rounds: Seq<Seq<bool>>)
    requires
        forall|k: int| 0 <= k < rounds.len() ==> rounds[k].len() == 3,
    ensures
        run(0, rounds, rounds.len() as int) == 0 || in_tiers(run(0, rounds, rounds.len() as int)),
        run(0, rounds, rounds.len() as int) != 0 ==> order(run(0, rounds, rounds.len() as int))[0] == run(0, rounds, rounds.len() as int),
{
    run_winner_bounded(0, rounds, 0);
}

/* ---------- B. registerSlotsSafe index-based advancement ---------- */

struct SlotState {
    candidates: Seq<nat>, // names may repeat arbitrarily
    index: nat,
    failures: nat,
    bound: bool,
    disposed: bool,
}

spec fn next_index(s: SlotState) -> nat {
    if s.index + 1 < s.candidates.len() { s.index + 1 } else { s.candidates.len() }
}

spec fn fail_step(s: SlotState) -> SlotState {
    SlotState { index: next_index(s), failures: s.failures + 1, ..s }
}

spec fn can_attempt(s: SlotState) -> bool {
    !s.disposed && !s.bound && s.index < s.candidates.len()
}

spec fn fail_many(s: SlotState, k: nat) -> SlotState
    decreases k,
{
    if k == 0 { s } else { fail_many(fail_step(s), (k - 1) as nat) }
}

/// T10: a failed candidate always advances the index by exactly one (never stalls on indexOf).
proof fn next_index_strictly_increases(s: SlotState)
    requires
        s.index + 1 < s.candidates.len(),
    ensures
        next_index(s) == s.index + 1,
        next_index(s) > s.index,
{
}

/// T11: for ANY starting index and ANY duplicate candidate names, k failures consume k distinct indices.
proof fn index_advances_exactly(s: SlotState, k: nat)
    requires
        s.index + k <= s.candidates.len(),
        !s.bound && !s.disposed,
    ensures
        fail_many(s, k).index == s.index + k,
        fail_many(s, k).failures == s.failures + k,
        fail_many(s, k).candidates == s.candidates,
        fail_many(s, k).bound == s.bound,
        fail_many(s, k).disposed == s.disposed,
    decreases k,
{
    if k > 0 {
        assert(s.index + 1 <= s.candidates.len());
        assert(next_index(s) == s.index + 1);
        assert(fail_many(s, k) == fail_many(fail_step(s), (k - 1) as nat));
        index_advances_exactly(fail_step(s), (k - 1) as nat);
    }
}

/// T12: after len(candidates) failures there is no candidate left to try.
proof fn exhaustion_stops(candidates: Seq<nat>)
    requires
        candidates.len() > 0,
    ensures
        !can_attempt(fail_many(SlotState { candidates: candidates, index: 0, failures: 0, bound: false, disposed: false }, candidates.len())),
{
    let init = SlotState { candidates: candidates, index: 0, failures: 0, bound: false, disposed: false };
    index_advances_exactly(init, candidates.len());
    let s = fail_many(init, candidates.len());
    index_advances_exactly(init, candidates.len());
    assert(s.index == candidates.len());
    assert(!can_attempt(s));
}

/// T13: `disposed` is an absorbing state (dispose stops timeout fallback too).
proof fn disposed_absorbing(s: SlotState)
    requires
        s.disposed,
    ensures
        !can_attempt(s),
        !can_attempt(fail_step(s)),
{
}

/// T14: once bound, no fallback candidate is ever attempted.
proof fn bound_absorbing(s: SlotState)
    requires
        s.bound,
    ensures
        !can_attempt(s),
        !can_attempt(fail_step(s)),
{
}

/// T15: failures are bounded by the candidate list length for any finite execution.
proof fn failures_bounded(candidates: Seq<nat>, k: nat)
    requires
        k <= candidates.len(),
    ensures
        fail_many(SlotState { candidates: candidates, index: 0, failures: 0, bound: false, disposed: false }, k).failures <= candidates.len(),
{
    let init = SlotState { candidates: candidates, index: 0, failures: 0, bound: false, disposed: false };
    assert(fail_many(init, k).failures == k) by {
        index_advances_exactly(init, k);
    };
}

/* ---------- C. writeReport per-record owner attribution ---------- */

struct Rec {
    owner: nat, // 0 = record has no plugin field
    tag: nat,
}

spec fn effective_owner(r: Rec, flush_plugin: nat) -> nat {
    if r.owner != 0 { r.owner }
    else if flush_plugin != 0 { flush_plugin }
    else { 0 }
}

spec fn attributed(recs: Seq<Rec>, i: int, flush: nat) -> Seq<Rec>
    decreases recs.len() - i,
{
    if i >= recs.len() { seq![] }
    else {
        let r = recs[i];
        seq![Rec { owner: effective_owner(r, flush), tag: r.tag }] + attributed(recs, i + 1, flush)
    }
}

spec fn count_attr(recs: Seq<Rec>, owner: nat, flush: nat, i: int) -> nat
    decreases recs.len() - i,
{
    if i >= recs.len() { 0 }
    else if effective_owner(recs[i], flush) == owner {
        1 + count_attr(recs, owner, flush, i + 1)
    } else {
        count_attr(recs, owner, flush, i + 1)
    }
}

spec fn filter_attr(recs: Seq<Rec>, owner: nat, flush: nat, i: int) -> Seq<Rec>
    decreases recs.len() - i,
{
    if i >= recs.len() { seq![] }
    else if effective_owner(recs[i], flush) == owner {
        seq![Rec { owner: effective_owner(recs[i], flush), tag: recs[i].tag }] + filter_attr(recs, owner, flush, i + 1)
    } else {
        filter_attr(recs, owner, flush, i + 1)
    }
}

// Mirrors writeReport: plugins[owner].records = ownerRecords.length ? ownerRecords : (previous.records || []).
spec fn merged_bucket(old_bucket: Seq<Rec>, incoming: Seq<Rec>, owner: nat, flush: nat) -> Seq<Rec> {
    if count_attr(incoming, owner, flush, 0) > 0 {
        filter_attr(incoming, owner, flush, 0)
    } else {
        old_bucket
    }
}

/// T16: a record's own plugin always wins over the flusher's plugin.
proof fn owner_from_record_first(r: Rec, flush: nat)
    requires
        r.owner != 0,
    ensures
        effective_owner(r, flush) == r.owner,
{
}

/// T17: only a record without plugin falls back to the flusher.
proof fn fallback_to_flusher(r: Rec, flush: nat)
    requires
        r.owner == 0 && flush != 0,
    ensures
        effective_owner(r, flush) == flush,
{
}

/// T18: record without plugin and flusher without plugin goes to unknown bucket.
proof fn unknown_bucket(r: Rec)
    requires
        r.owner == 0,
    ensures
        effective_owner(r, 0) == 0,
{
}

/// T19: a record belonging to B is never attributed to flusher A (A != B).
proof fn no_cross_attribution(r: Rec, flusher: nat)
    requires
        r.owner != 0 && r.owner != flusher,
    ensures
        effective_owner(r, flusher) != flusher,
{
}

/// T20: attribution never drops or invents records, for arbitrary unbounded input length.
proof fn attribution_length_preserved(recs: Seq<Rec>, i: int, flush: nat)
    requires
        0 <= i <= recs.len(),
    ensures
        attributed(recs, i, flush).len() == recs.len() - i,
    decreases recs.len() - i,
{
    if i < recs.len() {
        attribution_length_preserved(recs, i + 1, flush);
        assert(attributed(recs, i, flush).len() == 1 + (recs.len() - (i + 1)));
    }
}

/// T21: a single record reaches exactly its effective owner's bucket.
proof fn record_reaches_owner(r: Rec, flush: nat)
    ensures
        attributed(seq![r], 0, flush).len() == 1,
        attributed(seq![r], 0, flush)[0].owner == effective_owner(r, flush),
        attributed(seq![r], 0, flush)[0].tag == r.tag,
{
    assert(attributed(seq![r], 1, flush).len() == 0);
    assert(attributed(seq![r], 0, flush).len() == 1);
}

/// T22: no record of another plugin is ever attributed to the flusher (batch version).
proof fn batch_no_cross_attribution(recs: Seq<Rec>, i: int, flusher: nat)
    requires
        0 <= i <= recs.len(),
        forall|k: int| i <= k < recs.len() ==> recs[k].owner != 0 && recs[k].owner != flusher,
    ensures
        forall|k: int| 0 <= k < recs.len() - i ==> attributed(recs, i, flusher)[k].owner != flusher,
    decreases recs.len() - i,
{
    if i < recs.len() {
        let head = Rec { owner: effective_owner(recs[i], flusher), tag: recs[i].tag };
        assert(attributed(recs, i, flusher) == seq![head] + attributed(recs, i + 1, flusher));
        assert(head.owner != flusher);
        batch_no_cross_attribution(recs, i + 1, flusher);
        assert forall|k: int| 0 <= k < recs.len() - i implies attributed(recs, i, flusher)[k].owner != flusher by {
            if k == 0 {
                assert(attributed(recs, i, flusher)[0] == head);
            } else {
                assert(attributed(recs, i + 1, flusher).len() == recs.len() - (i + 1)) by {
                    attribution_length_preserved(recs, i + 1, flusher);
                };
                assert(k < (seq![head] + attributed(recs, i + 1, flusher)).len());
                assert(attributed(recs, i, flusher)[k] == attributed(recs, i + 1, flusher)[k - 1]);
            }
        }
    }
}

/// T23: non-empty incoming records for `owner` replace the previous bucket (last write wins).
proof fn incoming_replaces_bucket(old_bucket: Seq<Rec>, incoming: Seq<Rec>, owner: nat, flush: nat)
    requires
        count_attr(incoming, owner, flush, 0) > 0,
    ensures
        merged_bucket(old_bucket, incoming, owner, flush) == filter_attr(incoming, owner, flush, 0),
{
}

/// T24: empty incoming records for `owner` keep the previous bucket (records fallback).
proof fn empty_incoming_keeps_bucket(old_bucket: Seq<Rec>, incoming: Seq<Rec>, owner: nat, flush: nat)
    requires
        count_attr(incoming, owner, flush, 0) == 0,
    ensures
        merged_bucket(old_bucket, incoming, owner, flush) == old_bucket,
{
}

/// T25: a filtered bucket contains only records belonging to that owner.
proof fn filter_attr_owner_pure(recs: Seq<Rec>, owner: nat, flush: nat, i: int)
    requires
        0 <= i <= recs.len(),
    ensures
        forall|k: int| 0 <= k < filter_attr(recs, owner, flush, i).len()
            ==> filter_attr(recs, owner, flush, i)[k].owner == owner,
    decreases recs.len() - i,
{
    if i < recs.len() {
        filter_attr_owner_pure(recs, owner, flush, i + 1);
        if effective_owner(recs[i], flush) == owner {
            let head = Rec { owner: effective_owner(recs[i], flush), tag: recs[i].tag };
            reveal_with_fuel(filter_attr, 2);
            assert(filter_attr(recs, owner, flush, i) == seq![head] + filter_attr(recs, owner, flush, i + 1));
            assert(head.owner == owner);
            assert forall|k: int| 0 <= k < filter_attr(recs, owner, flush, i).len()
                implies filter_attr(recs, owner, flush, i)[k].owner == owner by {
                if k == 0 {
                    assert(filter_attr(recs, owner, flush, i)[0] == head);
                } else {
                    assert(k - 1 < filter_attr(recs, owner, flush, i + 1).len());
                    assert(filter_attr(recs, owner, flush, i)[k] == filter_attr(recs, owner, flush, i + 1)[k - 1]);
                }
            }
        } else {
            reveal_with_fuel(filter_attr, 2);
            assert(filter_attr(recs, owner, flush, i) == filter_attr(recs, owner, flush, i + 1));
        }
    }
}

/// T26: a merged bucket stays pure for its target owner in both branches.
proof fn merged_bucket_owner_pure(old_bucket: Seq<Rec>, incoming: Seq<Rec>, owner: nat, flush: nat)
    requires
        forall|k: int| 0 <= k < old_bucket.len() ==> old_bucket[k].owner == owner,
    ensures
        forall|k: int| 0 <= k < merged_bucket(old_bucket, incoming, owner, flush).len()
            ==> merged_bucket(old_bucket, incoming, owner, flush)[k].owner == owner,
{
    if count_attr(incoming, owner, flush, 0) > 0 {
        filter_attr_owner_pure(incoming, owner, flush, 0);
    }
}

} // verus!

fn main() {}
