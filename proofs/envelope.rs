// Verus proof: official RPC result envelope normalization (lib/local.cjs `normalizeResult`).
// Mirrors the post-fix branch order:
//   - {ok:false, error:{code:string(non-empty), message:string}} => keep code/message, fill details:{};
//   - {ok:false, error:object with string message}               => upgrade to plugin/error, keep message;
//   - {ok:false, error:string}                                   => upgrade to plugin/error, keep string;
//   - {ok:false, error:undefined}                                => upgrade with "unknown error";
//   - {ok:false, error:null|number|...}                          => upgrade with String(error);
//   - anything else ({ok:true,...} or bare value)                => {ok:true, value}.
// The pre-fix version left non-string/non-object errors unshaped; the exhaustive test caught it.

use vstd::prelude::*;

verus! {

spec fn plugin_error_code() -> nat { 9001 }
spec fn unknown_error_msg() -> nat { 9002 }

struct Input {
    bare: bool,          // true = not an object with boolean `ok`
    ok: bool,            // result.ok (meaningful when !bare)
    err_kind: nat,       // 0=undefined, 1=string, 2=object, 3=other
    err_code: nat,       // 0 = no non-empty string code
    has_message: bool,   // typeof error.message === 'string'
    msg: nat,            // string message token when has_message
    has_details: bool,   // details is an object
    token: nat,          // value of bare / ok.value / string-or-other error token
}

struct Out {
    ok: bool,
    value: nat,
    code: nat,
    message: nat,
    details_ok: bool,
}

spec fn out_eq(a: Out, b: Out) -> bool {
    a.ok == b.ok && a.value == b.value && a.code == b.code
        && a.message == b.message && a.details_ok == b.details_ok
}

/// Output is always a valid official envelope:
/// {ok:true,value} or {ok:false,error:{code:string,message:string,details:object}}.
spec fn valid_envelope(o: Out) -> bool {
    o.ok || (!o.ok && o.code != 0 && o.details_ok)
}

spec fn shaped_err(i: Input) -> bool {
    !i.bare && !i.ok && i.err_kind == 2 && i.err_code != 0 && i.has_message
}

spec fn normalize(i: Input) -> Out {
    if !i.bare && !i.ok {
        if shaped_err(i) {
            // code/message preserved, details filled if absent
            Out { ok: false, value: 0, code: i.err_code, message: i.msg, details_ok: true }
        } else if i.has_message {
            Out { ok: false, value: 0, code: plugin_error_code(), message: i.msg, details_ok: true }
        } else {
            Out {
                ok: false, value: 0, code: plugin_error_code(),
                message: if i.err_kind == 0 { unknown_error_msg() } else { i.token },
                details_ok: true,
            }
        }
    } else {
        Out { ok: true, value: i.token, code: 0, message: 0, details_ok: true }
    }
}

/// Feed an output back into normalize (round-trip model).
spec fn as_input(o: Out) -> Input {
    if o.ok {
        Input {
            bare: false, ok: true, err_kind: 3, err_code: 0,
            has_message: false, msg: 0, has_details: false, token: o.value,
        }
    } else {
        Input {
            bare: false, ok: false, err_kind: 2, err_code: o.code,
            has_message: true, msg: o.message, has_details: true, token: o.message,
        }
    }
}

/// T1: normalize always produces a valid official envelope (no preconditions).
proof fn normalized_always_valid_envelope(i: Input)
    ensures
        valid_envelope(normalize(i)),
{
    if i.bare || i.ok {
    } else if shaped_err(i) {
    } else {
    }
}

/// T2: input already shaped (or ok:true) passes through unchanged.
proof fn shaped_passthrough(i: Input)
    requires
        (i.bare || i.ok) || shaped_err(i),
    ensures
        normalize(i).ok == (i.bare || i.ok),
        !(i.bare || i.ok) ==> normalize(i).code == i.err_code && normalize(i).message == i.msg,
        (i.bare || i.ok) ==> normalize(i).value == i.token,
{
}

/// T3: every failure result stays a failure (never silently succeeds).
proof fn failure_never_becomes_ok(i: Input)
    requires
        !i.bare && !i.ok,
    ensures
        !normalize(i).ok,
        normalize(i).code != 0,
        normalize(i).details_ok,
{
}

/// T4: unshaped error with a string message is upgraded with code=plugin/error and keeps message.
proof fn unshaped_error_upgraded(i: Input)
    requires
        !i.bare && !i.ok && !shaped_err(i) && i.has_message,
    ensures
        normalize(i).code == plugin_error_code(),
        normalize(i).message == i.msg,
{
}

/// T5: undefined error gets the fixed "unknown error" message token.
proof fn undefined_error_message(i: Input)
    requires
        !i.bare && !i.ok && i.err_kind == 0 && !i.has_message,
    ensures
        normalize(i).code == plugin_error_code(),
        normalize(i).message == unknown_error_msg(),
{
}

/// T6: non-object/non-string error (null, number, ...) is stringified, never left raw.
proof fn other_error_stringified(i: Input)
    requires
        !i.bare && !i.ok && i.err_kind == 3 && !i.has_message,
    ensures
        normalize(i).code == plugin_error_code(),
        normalize(i).message == i.token,
{
}

/// T7: idempotence for arbitrary finite input (all integer/boolean fields unbounded).
proof fn normalize_idempotent(i: Input)
    ensures
        out_eq(normalize(as_input(normalize(i))), normalize(i)),
{
    let o = normalize(i);
    assert(out_eq(normalize(as_input(o)), o));
}

/// T8: code/message are preserved when only `details` was missing on a shaped error.
/// err_code != 0 && has_message && !has_details still satisfies shaped_err.
proof fn missing_details_preserved_code(i: Input)
    requires
        !i.bare && !i.ok && i.err_kind == 2 && i.err_code != 0
            && i.has_message && !i.has_details,
    ensures
        normalize(i).code == i.err_code,
        normalize(i).message == i.msg,
        normalize(i).details_ok,
{
}

} // verus!

fn main() {}
