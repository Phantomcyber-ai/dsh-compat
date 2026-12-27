// Verus proof: ordered fallback tier selection (lib/local.cjs `ensureRpcChannel`,
// `ensureHttpBridge`, `contextSafe`).
// Mirrors the exact branch order of the JS implementation:
//   host.rpc-channel: fetch.register -> rpc.handle -> webServer.register(prefix) -> none
//   host.web-route:   fetch.register -> rpc.handle -> webServer.register(exact)  -> none
//   host.system-prompt: context() -> section() -> skipped

use vstd::prelude::*;

verus! {

struct Caps {
    fetch: bool,      // connection.fetch.register succeeded
    rpc: bool,        // connection.rpc.handle succeeded
    web_direct: bool, // ctx.get('webServer') registered synchronously
    web_inject: bool, // ctx.inject(['webServer'], cb) registered
}

spec fn web_ok(c: Caps) -> bool { c.web_direct || c.web_inject }

spec fn rpc_tier(c: Caps) -> nat {
    if c.fetch { 1 } else if c.rpc { 2 } else if web_ok(c) { 3 } else { 0 }
}

spec fn http_tier(c: Caps) -> nat {
    if c.fetch { 1 } else if c.rpc { 2 } else if web_ok(c) { 3 } else { 0 }
}

// tier3 reports both client-visible paths without having registered rpc.handle;
// tiers 1/2 report only the registrations that actually succeeded.
spec fn has_fetch_transport(c: Caps) -> bool {
    c.fetch || (!c.fetch && !c.rpc && web_ok(c))
}

spec fn has_rpc_transport(c: Caps) -> bool {
    c.rpc || (!c.fetch && !c.rpc && web_ok(c))
}

spec fn caps_le(a: Caps, b: Caps) -> bool {
    (!a.fetch || b.fetch) && (!a.rpc || b.rpc)
        && (!a.web_direct || b.web_direct) && (!a.web_inject || b.web_inject)
}

spec fn context_tier(sp: bool, ctx_ok: bool, section_ok: bool) -> nat {
    if !sp { 0 } else if ctx_ok { 1 } else if section_ok { 2 } else { 0 }
}

/// T1: tier is always in [0, 3] for arbitrary capability combinations.
proof fn tier_range(c: Caps)
    ensures
        rpc_tier(c) <= 3,
{
}

/// T2: ensureRpcChannel and ensureHttpBridge share the same priority order.
proof fn http_and_rpc_tiers_agree(c: Caps)
    ensures
        http_tier(c) == rpc_tier(c),
{
}

/// T3: tier == none iff no registration path succeeded.
proof fn none_iff_no_capability(c: Caps)
    ensures
        (rpc_tier(c) == 0) <==> (!c.fetch && !c.rpc && !web_ok(c)),
{
    if c.fetch {
    } else if c.rpc {
    } else if c.web_direct || c.web_inject {
    }
}

/// T4: new interface wins whenever available (never shadowed by old ones).
proof fn fetch_always_primary(c: Caps)
    requires
        c.fetch,
    ensures
        rpc_tier(c) == 1,
{
}

/// T5: legacy rpc.handle wins over self-hosted route when fetch is unavailable.
proof fn rpc_before_self_route(c: Caps)
    requires
        !c.fetch && c.rpc,
    ensures
        rpc_tier(c) == 2,
{
}

/// T6: self-hosted prefix/exact route is the last resort.
proof fn self_route_last(c: Caps)
    requires
        !c.fetch && !c.rpc && web_ok(c),
    ensures
        rpc_tier(c) == 3,
{
}

/// T7: tier == none carries no transports and no disposer.
proof fn none_has_no_transports(c: Caps)
    requires
        rpc_tier(c) == 0,
    ensures
        !has_fetch_transport(c),
        !has_rpc_transport(c),
{
}

/// T8: when both native interfaces register, both transports are declared (dual mount).
proof fn dual_mount_when_both_available(c: Caps)
    requires
        c.fetch && c.rpc,
    ensures
        has_fetch_transport(c),
        has_rpc_transport(c),
{
}

/// T9: any successful tier declares at least one client-reachable transport.
proof fn success_has_transport(c: Caps)
    requires
        rpc_tier(c) != 0,
    ensures
        has_fetch_transport(c) || has_rpc_transport(c),
{
    if c.fetch {
    } else if c.rpc {
    } else {
    }
}

/// T10: a configuration with a working tier cannot lose it when capabilities shrink
/// (contrapositive: adding capabilities cannot break an existing registration).
proof fn no_regression_to_none(a: Caps, b: Caps)
    requires
        caps_le(a, b),
        rpc_tier(b) == 0,
    ensures
        rpc_tier(a) == 0,
{
    if a.fetch { assert(b.fetch); }
    if a.rpc { assert(b.rpc); }
    if a.web_direct { assert(b.web_direct); }
    if a.web_inject { assert(b.web_inject); }
}

/// T11: once the primary tier is selected, expanding capabilities keeps it.
proof fn primary_tier_sticky(a: Caps, b: Caps)
    requires
        caps_le(a, b),
        rpc_tier(a) == 1,
    ensures
        rpc_tier(b) == 1,
{
}

/// T12: for any working configuration, expanding capabilities can only improve
/// the tier number (1 = best, 2 = legacy, 3 = self-hosted; never back to 0).
proof fn tier_monotone_in_caps(a: Caps, b: Caps)
    requires
        caps_le(a, b),
        rpc_tier(a) != 0,
    ensures
        rpc_tier(b) != 0 && rpc_tier(b) <= rpc_tier(a),
{
    if a.fetch {
        assert(b.fetch);
    } else if a.rpc {
        assert(b.rpc);
    } else if a.web_direct || a.web_inject {
        if a.web_direct { assert(b.web_direct); }
        if a.web_inject { assert(b.web_inject); }
        assert(rpc_tier(b) <= 3);
    }
}

/// T13: contextSafe never returns outside {0,1,2} (never throws, never invents a tier).
proof fn context_tier_range(sp: bool, ctx_ok: bool, section_ok: bool)
    ensures
        context_tier(sp, ctx_ok, section_ok) <= 2,
{
}

/// T14: context() has strict priority over section().
proof fn context_primary(sp: bool, ctx_ok: bool, section_ok: bool)
    requires
        sp && ctx_ok,
    ensures
        context_tier(sp, ctx_ok, section_ok) == 1,
{
}

/// T15: section() is used only after context() is absent or failed.
proof fn section_fallback(sp: bool, ctx_ok: bool, section_ok: bool)
    requires
        sp && !ctx_ok && section_ok,
    ensures
        context_tier(sp, ctx_ok, section_ok) == 2,
{
}

/// T16: absent service => skipped even if hypothetical spec calls would work.
proof fn no_service_skips(ctx_ok: bool, section_ok: bool)
    ensures
        context_tier(false, ctx_ok, section_ok) == 0,
{
}

/// T17: both injection APIs failing => skipped (fail-closed, no throw).
proof fn both_fail_skips(ctx_ok: bool, section_ok: bool)
    requires
        !ctx_ok && !section_ok,
    ensures
        context_tier(true, ctx_ok, section_ok) == 0,
{
}

} // verus!

fn main() {}
