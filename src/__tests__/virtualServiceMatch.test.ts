import { describe, expect, it } from 'vitest';
import { describeHttpMatch } from '../lib/virtualServiceMatch';

describe('VirtualService HTTP match display', () => {
  it('shows a query-only conditional route instead of treating it as any request', () => {
    expect(describeHttpMatch({ queryParams: { debug: { exact: '1' } } })).toEqual({
      conditions: ['query debug exact: "1"'],
      unhandled: {},
      metadata: [],
      warnings: [],
    });
  });

  it('preserves operators, presence and negation for headers', () => {
    expect(
      describeHttpMatch({
        headers: {
          'x-env': { prefix: 'can' },
          'x-user': { regex: 'a.*' },
          'x-present': {},
        },
        withoutHeaders: { 'x-debug': { exact: 'true' }, 'x-secret': {} },
      }).conditions
    ).toEqual([
      'header x-env prefix: "can"',
      'header x-user regex: "a.*"',
      'header x-present: present',
      'without header x-debug exact: "true"',
      'header x-secret: absent',
    ]);
  });

  it('keeps headers named like request fields as header conditions', () => {
    // istiod builds a header matcher for these names too, so they still narrow the route.
    expect(
      describeHttpMatch({
        headers: {
          uri: { exact: '/foo' },
          method: { regex: 'GET|POST' },
          authority: {},
        },
      })
    ).toEqual({
      conditions: [
        'header uri exact: "/foo"',
        'header method regex: "GET|POST"',
        'header authority: present',
      ],
      unhandled: {},
      metadata: [],
      warnings: [],
    });
  });

  it('reads an empty or "*" regex StringMatch as a presence check', () => {
    expect(
      describeHttpMatch({
        headers: { 'x-a': { regex: '*' } },
        withoutHeaders: { 'x-b': { regex: '*' } },
        queryParams: { debug: {}, trace: { regex: '*' } },
      }).conditions
    ).toEqual([
      'header x-a: present',
      'header x-b: absent',
      'query debug: present',
      'query trace: present',
    ]);
  });

  it('names JWT claim routes as claims rather than headers', () => {
    expect(
      describeHttpMatch({
        headers: { '@request.auth.claims.group': { exact: 'admin' } },
        withoutHeaders: { '@request.auth.claims[role][id]': { prefix: 'ops' } },
      }).conditions
    ).toEqual(['JWT claim group exact: "admin"', 'without JWT claim [role][id] prefix: "ops"']);
  });

  it('tells claims from headers the way istiod does', () => {
    // ToRoutingClaim compares the prefix ignoring case.
    expect(
      describeHttpMatch({ headers: { '@REQUEST.AUTH.CLAIMS.group': { exact: 'admin' } } })
        .conditions
    ).toEqual(['JWT claim group exact: "admin"']);
    // Without a `.name` or `[name]` after the prefix, the name is a plain header.
    expect(
      describeHttpMatch({
        headers: {
          '@request.auth.claimsOops': { exact: 'x' },
          '@request.auth.claims.': { exact: 'x' },
          '@request.auth.claims[]': { exact: 'x' },
          '@request.auth.claims[a]b': { exact: 'x' },
        },
      }).conditions
    ).toEqual([
      'header @request.auth.claimsOops exact: "x"',
      'header @request.auth.claims. exact: "x"',
      'header @request.auth.claims[] exact: "x"',
      'header @request.auth.claims[a]b exact: "x"',
    ]);
  });

  it('does not read an empty claim match as a presence check', () => {
    // Only header matchers get the presence conversion; a claim keeps its match as written.
    expect(
      describeHttpMatch({
        headers: { '@request.auth.claims.group': {} },
        withoutHeaders: { '@request.auth.claims[role]': { regex: '*' } },
      })
    ).toEqual({
      conditions: [],
      unhandled: {
        'headers.@request.auth.claims.group': '{}',
        'withoutHeaders.@request.auth.claims[role]': { regex: '*' },
      },
      metadata: [],
      warnings: [
        'invalid: validation allows JWT claims only on a VirtualService bound to gateways, not mesh; a client sidecar never reads them',
      ],
    });
  });

  it('shows scheme, URI case flag and workload selectors without mixing up metadata', () => {
    expect(
      describeHttpMatch({
        name: 'canary',
        statPrefix: 'special',
        scheme: { exact: 'https' },
        uri: { prefix: '/api' },
        sourceNamespace: 'shop',
        sourceLabels: { app: 'client' },
        ignoreUriCase: true,
      })
    ).toEqual({
      conditions: [
        'URI prefix: "/api" (any case)',
        'scheme exact: "https"',
        'source label app="client"',
        'source namespace: shop',
      ],
      unhandled: {},
      metadata: ['match name: canary', 'stats prefix: special'],
      warnings: ['at a waypoint, this match is dropped: ambient does not support sourceLabels'],
    });
  });

  it('does not check source selectors on a match that lists gateways', () => {
    const match = {
      sourceLabels: { app: 'client' },
      sourceNamespace: 'shop',
      gateways: ['mesh'],
    };
    const notChecked = [
      'source label app="client" (not checked: this match lists gateways)',
      'source namespace: shop (not checked: this match lists gateways)',
    ];
    const waypoint = 'at a waypoint, this match is dropped: ambient does not support sourceLabels';
    // The match's own gateways decide, whatever the VirtualService binds.
    expect(describeHttpMatch(match)).toEqual({
      conditions: ['gateways: mesh'],
      unhandled: {},
      metadata: [],
      warnings: [...notChecked, waypoint],
    });
    expect(describeHttpMatch(match, { gateways: ['mesh', 'ingress'] }).warnings).toEqual([
      ...notChecked,
      waypoint,
    ]);
    // Bound to gateways only, the VirtualService never reaches a waypoint.
    expect(describeHttpMatch(match, { gateways: ['ingress'] }).warnings).toEqual(notChecked);
  });

  it('compares source selectors with the gateway Pods when mesh is not bound', () => {
    const match = { sourceLabels: { app: 'client' }, sourceNamespace: 'shop' };
    expect(describeHttpMatch(match, { gateways: ['ingress'] })).toEqual({
      conditions: ['source label app="client"', 'source namespace: shop'],
      unhandled: {},
      metadata: [],
      warnings: ["at a gateway, source selectors are compared with the gateway's own Pods"],
    });
  });

  it('says how a waypoint reads source selectors', () => {
    expect(describeHttpMatch({ sourceLabels: { app: 'client' } }).warnings).toEqual([
      'at a waypoint, this match is dropped: ambient does not support sourceLabels',
    ]);
    expect(describeHttpMatch({ sourceNamespace: 'shop' }, { gateways: ['mesh'] }).warnings).toEqual(
      ["at a waypoint, source namespace is the waypoint's own, not the client's"]
    );
    // A match that lists gateways never reads sourceNamespace, waypoint included.
    expect(describeHttpMatch({ sourceNamespace: 'shop', gateways: ['mesh'] }).warnings).toEqual([
      'source namespace: shop (not checked: this match lists gateways)',
    ]);
    expect(
      describeHttpMatch({ sourceNamespace: 'shop' }, { gateways: ['ingress'] }).warnings
    ).toEqual(["at a gateway, source selectors are compared with the gateway's own Pods"]);
  });

  it('notes both readings when mesh and a gateway are bound together', () => {
    // The gateway builds a route from the same match and compares the
    // selectors with its own Pods, while sidecars compare the client's.
    const match = { sourceLabels: { app: 'client' }, sourceNamespace: 'shop' };
    expect(describeHttpMatch(match, { gateways: ['mesh', 'shop/ingress'] })).toEqual({
      conditions: ['source label app="client"', 'source namespace: shop'],
      unhandled: {},
      metadata: [],
      warnings: [
        "at a gateway, source selectors are compared with the gateway's own Pods",
        'at a waypoint, this match is dropped: ambient does not support sourceLabels',
      ],
    });
    expect(
      describeHttpMatch({ sourceNamespace: 'shop' }, { gateways: ['shop/ingress', 'mesh'] })
        .warnings
    ).toEqual([
      "at a gateway, source selectors are compared with the gateway's own Pods",
      "at a waypoint, source namespace is the waypoint's own, not the client's",
    ]);
    // Binding mesh alone, or mesh spelled twice, involves no gateway.
    expect(describeHttpMatch(match, { gateways: ['mesh', 'mesh'] }).warnings).toEqual([
      'at a waypoint, this match is dropped: ambient does not support sourceLabels',
    ]);
  });

  it('makes no gateway-based claim for a delegate, whose root decides', () => {
    const match = { sourceLabels: { app: 'client' }, sourceNamespace: 'shop' };
    // A delegate's own gateways are ignored, so "gateway Pods" does not hold.
    // A waypoint drops the merged match for its labels, whatever the root's gateways.
    for (const gateways of [undefined, ['ingress'], ['mesh']]) {
      expect(describeHttpMatch(match, { gateways, delegate: true }).warnings).toEqual([
        'at a waypoint, this match is dropped: ambient does not support sourceLabels',
      ]);
    }
    // The root's match can bring gateways that turn sourceNamespace off, so
    // the waypoint's namespace reading is not claimed for a delegate.
    expect(describeHttpMatch({ sourceNamespace: 'shop' }, { delegate: true }).warnings).toEqual([]);
    // The match's own gateways survive the merge, so they still turn the selectors off.
    expect(
      describeHttpMatch({ ...match, gateways: ['mesh'] }, { delegate: true }).warnings
    ).toEqual([
      'source label app="client" (not checked: this match lists gateways)',
      'source namespace: shop (not checked: this match lists gateways)',
      'at a waypoint, this match is dropped: ambient does not support sourceLabels',
    ]);
  });

  it('reads an empty or "*" regex method, authority or scheme as a presence check', () => {
    // istiod builds these as `:method`, `:authority` and `:scheme` header matchers.
    expect(describeHttpMatch({ method: {}, authority: { regex: '*' }, scheme: {} })).toEqual({
      conditions: ['method: present', 'scheme: present', 'authority: present'],
      unhandled: {},
      metadata: [],
      warnings: [],
    });
    // The URI is a path matcher: an empty one is not a presence check.
    expect(describeHttpMatch({ uri: {} })).toEqual({
      conditions: [],
      unhandled: { uri: '{}' },
      metadata: [],
      warnings: [],
    });
  });

  it('flags JWT claims on a VirtualService that validation rejects them on', () => {
    const claim = { headers: { '@request.auth.claims.group': { exact: 'admin' } } };
    const without = { withoutHeaders: { '@request.auth.claims[role]': { exact: 'ops' } } };
    // No gateways, mesh among them, or a delegate (which has none): rejected.
    for (const context of [{}, { gateways: ['mesh', 'shop/ingress'] }, { delegate: true }]) {
      for (const match of [
        claim,
        without,
        { ...claim, ...without },
        { ...claim, gateways: ['shop/ingress'] },
      ]) {
        expect(describeHttpMatch(match, context).warnings).toEqual([
          'invalid: validation allows JWT claims only on a VirtualService bound to gateways, not mesh; a client sidecar never reads them',
        ]);
      }
    }
    // Bound to gateways only: accepted, and read where a RequestAuthentication runs.
    expect(describeHttpMatch(claim, { gateways: ['shop/ingress'] }).warnings).toEqual([]);
    expect(describeHttpMatch(without, { gateways: ['shop/ingress'] }).warnings).toEqual([]);
    // A plain header that only looks like a claim gets no note.
    expect(
      describeHttpMatch({ headers: { '@request.auth.claimsX': { exact: 'a' } } }).warnings
    ).toEqual([]);
  });

  it('does not fail on entries the CRD schema would reject', () => {
    expect(describeHttpMatch(null as any)).toEqual({
      conditions: [],
      unhandled: { match: 'null' },
      metadata: [],
      warnings: [],
    });
    expect(describeHttpMatch({ gateways: 'mesh' } as any).unhandled).toEqual({ gateways: 'mesh' });
    expect(describeHttpMatch({ sourceLabels: 'app' } as any).unhandled).toEqual({
      sourceLabels: 'app',
    });
  });

  it('reads empty strings and a 0 port as unset, as proto3 does', () => {
    expect(describeHttpMatch({ sourceNamespace: '', port: 0, name: '', statPrefix: '' })).toEqual({
      conditions: [],
      unhandled: {},
      metadata: [],
      warnings: [],
    });
  });

  it('keeps unknown fields alongside known ones for InlineSpec', () => {
    expect(
      describeHttpMatch({ method: { exact: 'GET' }, futurePredicate: { exact: 'yes' } })
    ).toEqual({
      conditions: ['method exact: "GET"'],
      unhandled: { futurePredicate: { exact: 'yes' } },
      metadata: [],
      warnings: [],
    });
  });

  it('keeps malformed and empty fields visible as unhandled values', () => {
    expect(describeHttpMatch({ headers: { 'x-env': { startsWith: 'can' } }, future: {} })).toEqual({
      conditions: [],
      unhandled: { 'headers.x-env': { startsWith: 'can' }, future: '{}' },
      metadata: [],
      warnings: [],
    });
  });

  it('does not imply ignoreUriCase changes a regex or an absent URI', () => {
    expect(describeHttpMatch({ uri: { regex: '/api' }, ignoreUriCase: true })).toEqual({
      conditions: ['URI regex: "/api"'],
      unhandled: {},
      metadata: [],
      warnings: ['ignore URI case: true (no applicable URI exact/prefix match)'],
    });
    expect(describeHttpMatch({ ignoreUriCase: true })).toEqual({
      conditions: [],
      unhandled: {},
      metadata: [],
      warnings: ['ignore URI case: true (no applicable URI exact/prefix match)'],
    });
  });

  it('preserves unknown null values, even inside nested objects, for InlineSpec', () => {
    expect(describeHttpMatch({ future: null, nested: { missing: null, empty: {} } })).toEqual({
      conditions: [],
      unhandled: { future: 'null', nested: { missing: 'null', empty: '{}' } },
      metadata: [],
      warnings: [],
    });
  });
});
