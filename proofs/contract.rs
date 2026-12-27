// Verus proof: fail-closed contract predicates in dsh-compat.
//   A. assertUserMessageShape (lib/local.cjs §5)
//   B. specToJsonSchema / validateArgs (lib/local.cjs §5)
//   C. resolveClientEntry / first_existing selection (lib/local.cjs §0a)
//   D. webserver/authorize bail gate (consultAuthorize + selfExactRoute, lib/local.cjs §4)

use vstd::prelude::*;

verus! {

/* ---------- A. assertUserMessageShape (five required conditions) ---------- */

struct Msg {
    is_obj: bool,
    id_ok: bool,      // typeof data.id === 'string' && data.id.length > 0
    role_ok: bool,    // data.role === 'user'
    content_ok: bool, // Array.isArray(data.content)
    source_ok: bool,  // data.source is object with non-empty string kind
}

struct Check {
    ok: bool,
    err: nat, // 0 = no error, non-zero = distinct error code
}

spec fn msg_valid(m: Msg) -> bool {
    m.is_obj && m.id_ok && m.role_ok && m.content_ok && m.source_ok
}

spec fn assert_shape(m: Msg) -> Check {
    if !m.is_obj { Check { ok: false, err: 1 } }
    else if !m.id_ok { Check { ok: false, err: 2 } }
    else if !m.role_ok { Check { ok: false, err: 3 } }
    else if !m.content_ok { Check { ok: false, err: 4 } }
    else if !m.source_ok { Check { ok: false, err: 5 } }
    else { Check { ok: true, err: 0 } }
}

/// T1: ok iff all five conditions hold.
proof fn shape_ok_iff_all_five(m: Msg)
    ensures
        assert_shape(m).ok == msg_valid(m),
{
}

/// T2: any failure carries a non-zero error code (fail-closed reports why).
proof fn shape_fail_has_error(m: Msg)
    ensures
        !msg_valid(m) ==> assert_shape(m).err != 0,
        msg_valid(m) ==> assert_shape(m).err == 0,
{
}

/// T3: `id` condition alone is necessary.
proof fn shape_requires_id(m: Msg)
    requires
        !m.id_ok,
    ensures
        !assert_shape(m).ok,
{
}

/// T4: `role` condition alone is necessary.
proof fn shape_requires_role(m: Msg)
    requires
        !m.role_ok,
    ensures
        !assert_shape(m).ok,
{
}

/// T5: `content` condition alone is necessary.
proof fn shape_requires_content(m: Msg)
    requires
        !m.content_ok,
    ensures
        !assert_shape(m).ok,
{
}

/// T6: `source.kind` condition alone is necessary.
proof fn shape_requires_source(m: Msg)
    requires
        !m.source_ok,
    ensures
        !assert_shape(m).ok,
{
}

/* ---------- B. specToJsonSchema / validateArgs (local zero-dep fallback) ---------- */

// ptype: 0=string, 1=number, 2=integer, 3=boolean, 4=array, 5=object, >=6=unknown(default string)
// vtype: 1=string, 2=number, 3=boolean, 4=array, 5=object (other numbers = invalid)
struct Prop {
    key: nat,
    ptype: nat,
    required: bool,
    has_enum: bool,
    enum_lo: nat,
    enum_hi: nat,
}

struct Arg {
    key: nat,
    vtype: nat,
}

spec fn norm_type(ptype: nat) -> nat {
    if ptype <= 5 { ptype } else { 0 }
}

spec fn type_ok(ptype: nat, vtype: nat) -> bool {
    if norm_type(ptype) == 0 { vtype == 1 }
    else if norm_type(ptype) == 1 { vtype == 2 }
    else if norm_type(ptype) == 2 { vtype == 2 }
    else if norm_type(ptype) == 3 { vtype == 3 }
    else if norm_type(ptype) == 4 { vtype == 4 }
    else { vtype == 5 }
}

spec fn enum_ok(p: Prop, vtype: nat) -> bool {
    !p.has_enum || (vtype >= p.enum_lo && vtype <= p.enum_hi)
}

spec fn has_key(args: Seq<Arg>, k: nat, i: int) -> bool
    decreases args.len() - i,
{
    if i >= args.len() { false }
    else if args[i].key == k { true }
    else { has_key(args, k, i + 1) }
}

spec fn required_count(props: Seq<Prop>, args: Seq<Arg>, i: int) -> nat
    decreases props.len() - i,
{
    if i >= props.len() { 0 }
    else {
        let p = props[i];
        (if p.required && !has_key(args, p.key, 0) { 1nat } else { 0nat })
            + required_count(props, args, i + 1)
    }
}

spec fn mismatch_count(props: Seq<Prop>, args: Seq<Arg>, i: int) -> nat
    decreases props.len() - i,
{
    if i >= props.len() { 0 }
    else {
        let p = props[i];
        (if has_key(args, p.key, 0) && !(type_ok(p.ptype, value_type(args, p.key, 0)) && enum_ok(p, value_type(args, p.key, 0))) { 1nat } else { 0nat })
            + mismatch_count(props, args, i + 1)
    }
}

spec fn value_type(args: Seq<Arg>, k: nat, i: int) -> nat
    decreases args.len() - i,
{
    if i >= args.len() { 0 }
    else if args[i].key == k { args[i].vtype }
    else { value_type(args, k, i + 1) }
}

spec fn violations(props: Seq<Prop>, args: Seq<Arg>, is_obj: bool) -> nat {
    if !is_obj { 1 }
    else { required_count(props, args, 0) + mismatch_count(props, args, 0) }
}

/// T7: unknown spec types normalize to string, idempotently (specToJsonSchema default branch).
proof fn norm_type_idempotent(t: nat)
    ensures
        norm_type(norm_type(t)) == norm_type(t),
        norm_type(t) <= 5,
{
}

/// T8: non-object argument gets exactly one violation.
proof fn non_object_single_violation(props: Seq<Prop>, args: Seq<Arg>)
    ensures
        violations(props, args, false) == 1,
{
}

/// T9: required_count is bounded by the number of declared properties.
proof fn required_count_bounded(props: Seq<Prop>, args: Seq<Arg>, i: int)
    requires
        0 <= i <= props.len(),
    ensures
        required_count(props, args, i) <= props.len() - i,
    decreases props.len() - i,
{
    if i < props.len() {
        required_count_bounded(props, args, i + 1);
        assert(required_count(props, args, i) <= 1 + (props.len() - (i + 1)));
    }
}

/// T10: no false violations when all declared fields satisfy their schema.
proof fn valid_args_no_violations(props: Seq<Prop>, args: Seq<Arg>, i: int)
    requires
        0 <= i <= props.len(),
        forall|k: int| i <= k < props.len() ==>
            (!props[k].required || has_key(args, props[k].key, 0))
            && (!has_key(args, props[k].key, 0)
                || (type_ok(props[k].ptype, value_type(args, props[k].key, 0))
                    && enum_ok(props[k], value_type(args, props[k].key, 0)))),
    ensures
        required_count(props, args, i) == 0,
        mismatch_count(props, args, i) == 0,
    decreases props.len() - i,
{
    if i < props.len() {
        assert(!(props[i].required && !has_key(args, props[i].key, 0)));
        assert(!(has_key(args, props[i].key, 0)
            && !(type_ok(props[i].ptype, value_type(args, props[i].key, 0))
                && enum_ok(props[i], value_type(args, props[i].key, 0)))));
        valid_args_no_violations(props, args, i + 1);
    }
}

/// Inductive lower bound: any missing required property in [i, len) contributes >= 1.
proof fn required_count_pos_if_exists(props: Seq<Prop>, args: Seq<Arg>, i: int)
    requires
        0 <= i <= props.len(),
        exists|k: int| i <= k < props.len() && props[k].required && !has_key(args, props[k].key, 0),
    ensures
        required_count(props, args, i) >= 1,
    decreases props.len() - i,
{
    if i < props.len() {
        if props[i].required && !has_key(args, props[i].key, 0) {
        } else {
            assert(required_count(props, args, i) == required_count(props, args, i + 1));
            required_count_pos_if_exists(props, args, i + 1);
        }
    }
}

/// Inductive lower bound: any invalid present property in [i, len) contributes >= 1.
proof fn mismatch_count_pos_if_exists(props: Seq<Prop>, args: Seq<Arg>, i: int)
    requires
        0 <= i <= props.len(),
        exists|k: int| i <= k < props.len() && has_key(args, props[k].key, 0)
            && !(type_ok(props[k].ptype, value_type(args, props[k].key, 0))
                && enum_ok(props[k], value_type(args, props[k].key, 0))),
    ensures
        mismatch_count(props, args, i) >= 1,
    decreases props.len() - i,
{
    if i < props.len() {
        if has_key(args, props[i].key, 0)
            && !(type_ok(props[i].ptype, value_type(args, props[i].key, 0))
                && enum_ok(props[i], value_type(args, props[i].key, 0))) {
        } else {
            assert(mismatch_count(props, args, i) == mismatch_count(props, args, i + 1));
            mismatch_count_pos_if_exists(props, args, i + 1);
        }
    }
}

/// T11: a missing required property always produces at least one violation.
proof fn missing_required_detected(props: Seq<Prop>, args: Seq<Arg>, idx: int)
    requires
        0 <= idx < props.len(),
        props[idx].required && !has_key(args, props[idx].key, 0),
    ensures
        violations(props, args, true) >= 1,
{
    required_count_pos_if_exists(props, args, 0);
}

/// T12: a type mismatch on a present property always produces at least one violation.
proof fn type_mismatch_detected(props: Seq<Prop>, args: Seq<Arg>, idx: int)
    requires
        0 <= idx < props.len(),
        has_key(args, props[idx].key, 0),
        !type_ok(props[idx].ptype, value_type(args, props[idx].key, 0)),
    ensures
        violations(props, args, true) >= 1,
{
    mismatch_count_pos_if_exists(props, args, 0);
}

/// T13: an enum violation on a present property always produces at least one violation.
proof fn enum_mismatch_detected(props: Seq<Prop>, args: Seq<Arg>, idx: int)
    requires
        0 <= idx < props.len(),
        has_key(args, props[idx].key, 0),
        !enum_ok(props[idx], value_type(args, props[idx].key, 0)),
    ensures
        violations(props, args, true) >= 1,
{
    mismatch_count_pos_if_exists(props, args, 0);
}

/* ---------- C. resolveClientEntry / first existing candidate ---------- */

// CONDITION_ORDER = ['node', 'default', 'browser', 'import', 'require']
spec fn cond_order() -> Seq<nat> { seq![0nat, 1, 2, 3, 4] }

spec fn first_existing(exists: Seq<bool>, i: int) -> nat
    decreases exists.len() - i,
{
    if i >= exists.len() { 0 }
    else if exists[i] { (i + 1) as nat }
    else { first_existing(exists, i + 1) }
}

/// T14: condition order is fixed and duplicate-free.
proof fn condition_order_stable()
    ensures
        cond_order().len() == 5,
        cond_order()[0] == 0 && cond_order()[1] == 1 && cond_order()[2] == 2
            && cond_order()[3] == 3 && cond_order()[4] == 4,
{
}

/// T15: a non-null result always points to an existing file (never fakes a pass).
proof fn first_existing_returns_existing(exists: Seq<bool>, i: int)
    requires
        0 <= i <= exists.len(),
    ensures
        first_existing(exists, i) == 0 || exists[(first_existing(exists, i) - 1) as int],
    decreases exists.len() - i,
{
    if i < exists.len() {
        if exists[i] {
        } else {
            reveal_with_fuel(first_existing, 2);
            first_existing_returns_existing(exists, i + 1);
        }
    }
}

/// T16: nothing before the chosen candidate existed (strict priority).
proof fn first_existing_is_first(exists: Seq<bool>, i: int)
    requires
        0 <= i <= exists.len(),
    ensures
        forall|j: int| i <= j < (first_existing(exists, i) - 1) ==> !exists[j],
    decreases exists.len() - i,
{
    if i < exists.len() {
        if exists[i] {
        } else {
            reveal_with_fuel(first_existing, 2);
            first_existing_is_first(exists, i + 1);
        }
    }
}

/// T17: all candidates missing => null (fail-closed, no fallback to a nonexistent file).
proof fn first_existing_none_when_all_missing(exists: Seq<bool>, i: int)
    requires
        0 <= i <= exists.len(),
        forall|j: int| i <= j < exists.len() ==> !exists[j],
    ensures
        first_existing(exists, i) == 0,
    decreases exists.len() - i,
{
    if i < exists.len() {
        reveal_with_fuel(first_existing, 2);
        first_existing_none_when_all_missing(exists, i + 1);
    }
}

/// T18: the returned index is bounded by the candidate list length.
proof fn first_existing_bounded(exists: Seq<bool>, i: int)
    requires
        0 <= i <= exists.len(),
    ensures
        first_existing(exists, i) <= exists.len(),
    decreases exists.len() - i,
{
    if i < exists.len() {
        if exists[i] {
        } else {
            reveal_with_fuel(first_existing, 2);
            first_existing_bounded(exists, i + 1);
        }
    }
}

/* ---------- D. webserver/authorize bail gate (tier-3 routes) ---------- */

struct Denial {
    status: nat, // 401 or 403
}

spec fn route_dispatched(denial: Option<Denial>, dispatched: bool) -> bool {
    match denial {
        Some(_) => false,
        None => dispatched,
    }
}

spec fn response_status(denial: Option<Denial>, normal_status: nat) -> nat {
    match denial {
        Some(d) => d.status,
        None => normal_status,
    }
}

/// T19: a denial always blocks dispatch, independent of handler state.
proof fn deny_blocks_dispatch(d: Denial, dispatched: bool)
    ensures
        !route_dispatched(Some(d), dispatched),
{
}

/// T20: no denial preserves the normal dispatch outcome.
proof fn no_deny_preserves(dispatched: bool)
    ensures
        route_dispatched(None, dispatched) == dispatched,
{
}

/// T21: denial status is preserved in the response, never overwritten by handler status.
proof fn deny_status_preserved(d: Denial, normal_status: nat)
    ensures
        response_status(Some(d), normal_status) == d.status,
        response_status(None, normal_status) == normal_status,
{
}

/// T22: gate outcome depends only on the bail verdict, not on downstream dispatch.
proof fn gate_independent_of_downstream(d: Option<Denial>, a: bool, b: bool)
    ensures
        route_dispatched(d, a) == route_dispatched(d, b) || d.is_none(),
{
}

} // verus!

fn main() {}
