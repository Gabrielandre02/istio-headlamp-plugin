import { describe, expect, it } from 'vitest';
import {
  effectiveMtls,
  namespaceWidePolicies,
  peerAuthenticationScope,
  peerAuthPrecedence,
  siblingsUnreadWhy,
} from '../lib/peerAuthScope';

const pa = (namespace: string, selectorLabels?: Record<string, string>) => ({
  metadata: { namespace },
  selectorLabels,
});

describe('peerAuthenticationScope', () => {
  it('reads a selectorless policy in the root namespace as mesh-wide', () => {
    expect(peerAuthenticationScope(pa('istio-system'), 'istio-system')).toContain('Mesh-wide');
  });

  // The AKS add-on puts the control plane, and with it the root namespace,
  // outside istio-system; mesh-wide is mesh-wide there too.
  it('follows the root namespace when it is not istio-system', () => {
    expect(peerAuthenticationScope(pa('aks-istio-system'), 'aks-istio-system')).toContain(
      'Mesh-wide'
    );
  });

  it('does not call istio-system mesh-wide when the root namespace is elsewhere', () => {
    expect(peerAuthenticationScope(pa('istio-system'), 'mesh-root')).toBe('Namespace istio-system');
  });

  it('reads a selector as narrowing the policy to those workloads', () => {
    expect(peerAuthenticationScope(pa('shop', { app: 'reviews' }), 'istio-system')).toBe(
      'Selected workloads'
    );
  });

  it('treats an empty selector in the root namespace as mesh-wide', () => {
    expect(peerAuthenticationScope(pa('mesh-root', {}), 'mesh-root')).toContain('Mesh-wide');
  });

  it('treats an empty selector outside the root namespace as namespace-wide', () => {
    expect(peerAuthenticationScope(pa('shop', {}), 'mesh-root')).toBe('Namespace shop');
  });

  it('reports a non-empty selector in the root namespace as ignored', () => {
    expect(peerAuthenticationScope(pa('mesh-root', { app: 'reviews' }), 'mesh-root')).toContain(
      'Ignored'
    );
  });

  it('names the namespace for a policy outside the root one', () => {
    expect(peerAuthenticationScope(pa('shop'), 'istio-system')).toBe('Namespace shop');
  });

  it('does not guess mesh-wide scope when the root namespace cannot be read', () => {
    expect(peerAuthenticationScope(pa('istio-system'), null)).toContain('Cannot determine');
  });

  it('does not claim a selector is effective when the root namespace cannot be read', () => {
    expect(peerAuthenticationScope(pa('shop', { app: 'reviews' }), null)).toContain(
      'Cannot determine'
    );
  });
});

describe('effectiveMtls', () => {
  type P = { name: string; attachmentKind: string; mtlsMode: string };
  const policy = (name: string, mtlsMode: string, attachmentKind = 'namespace'): P => ({
    name,
    attachmentKind,
    mtlsMode,
  });
  const nsStrict = policy('ns-strict', 'STRICT');
  const nsUnset = policy('ns-unset', 'UNSET');
  const meshStrict = policy('mesh-strict', 'STRICT');
  const meshUnset = policy('mesh-unset', 'UNSET');
  const perApp = policy('per-app', 'STRICT', 'selector');

  it('uses the oldest namespace-wide policy even when the API lists by name', () => {
    const newer = {
      ...nsStrict,
      metadata: { creationTimestamp: '2025-01-01T00:00:00Z' },
    };
    const older = {
      ...policy('b-permissive', 'PERMISSIVE'),
      metadata: { creationTimestamp: '2024-01-01T00:00:00Z' },
    };
    expect(effectiveMtls(read(newer, older), root(read()))).toMatchObject({
      source: 'namespace',
      policy: older,
    });
    expect(namespaceWidePolicies(read(newer, older))).toEqual([older, newer]);
  });

  it('uses the oldest mesh-wide policy when the namespace has none', () => {
    const newer = { ...meshStrict, metadata: { creationTimestamp: '2025-01-01T00:00:00Z' } };
    const older = {
      ...policy('b-permissive', 'PERMISSIVE'),
      metadata: { creationTimestamp: '2024-01-01T00:00:00Z' },
    };
    expect(effectiveMtls(read(), root(read(newer, older)))).toMatchObject({
      source: 'mesh',
      policy: older,
    });
  });

  const read = (...items: P[]) => ({ items, state: 'complete' as const });
  const refused = { items: null, state: 'unreadable' as const };
  const pending = { items: null, state: 'loading' as const };
  const root = (list: { items: P[] | null; state: any }, verified = true) => ({
    ...list,
    verified,
  });

  it('takes a namespace-wide policy with its own mode', () => {
    expect(effectiveMtls(read(nsStrict), root(read(meshStrict)))).toEqual({
      source: 'namespace',
      policy: nsStrict,
    });
  });

  it('falls back to the mesh-wide policy', () => {
    expect(effectiveMtls(read(perApp), root(read(meshStrict)))).toEqual({
      source: 'mesh',
      policy: meshStrict,
      via: undefined,
    });
  });

  it('reports the default only when both lists answered and no policy sets a mode', () => {
    expect(effectiveMtls(read(), root(read()))).toEqual({ source: 'default', via: undefined });
  });

  // The mesh-wide policy exists, so "no PeerAuthentication" would be wrong.
  it('keeps a mesh-wide policy that sets no mode alongside the default', () => {
    expect(effectiveMtls(read(perApp), root(read(meshUnset)))).toEqual({
      source: 'default',
      via: undefined,
      mesh: meshUnset,
    });
  });

  // UNSET or no mtls inherits from the parent, so the namespace policy alone
  // decides nothing.
  describe('a namespace-wide policy that sets no mode', () => {
    it('inherits the mesh-wide mode', () => {
      expect(effectiveMtls(read(nsUnset), root(read(meshStrict)))).toEqual({
        source: 'mesh',
        policy: meshStrict,
        via: nsUnset,
      });
    });

    it('inherits the default when the mesh sets none', () => {
      expect(effectiveMtls(read(nsUnset), root(read()))).toEqual({
        source: 'default',
        via: nsUnset,
      });
      expect(effectiveMtls(read(nsUnset), root(read(meshUnset)))).toEqual({
        source: 'default',
        via: nsUnset,
        mesh: meshUnset,
      });
    });

    it('is unknown when the root namespace cannot be read', () => {
      expect(effectiveMtls(read(nsUnset), root(refused))).toEqual({
        source: 'unknown',
        unreadable: 'root',
      });
    });
  });

  // The case from #35: the root namespace held a STRICT policy that a
  // read-only account could not see, and the page said PERMISSIVE.
  it('does not call an unreadable root namespace PERMISSIVE', () => {
    expect(effectiveMtls(read(), root(refused))).toEqual({ source: 'unknown', unreadable: 'root' });
  });

  it('does not look past an unreadable namespace to the mesh-wide policy', () => {
    // A namespace-wide policy there would override the mesh-wide one.
    expect(effectiveMtls(refused, root(read(meshStrict)))).toEqual({
      source: 'unknown',
      unreadable: 'namespace',
    });
  });

  it('lets an explicit namespace-wide mode decide even when the root is unreadable', () => {
    expect(effectiveMtls(read(nsStrict), root(refused, false))).toEqual({
      source: 'namespace',
      policy: nsStrict,
    });
  });

  // The mesh config could not be read, so the root namespace queried is the
  // control-plane namespace by default and the real one may hold STRICT.
  it('concludes nothing from a root namespace that is only a guess', () => {
    expect(effectiveMtls(read(), root(read(), false))).toEqual({
      source: 'unknown',
      unreadable: 'root-namespace',
    });
    expect(effectiveMtls(read(), root(read(meshStrict), false))).toEqual({
      source: 'unknown',
      unreadable: 'root-namespace',
    });
  });

  it('waits for pending lists instead of reporting the default', () => {
    expect(effectiveMtls(pending, root(read(meshStrict)))).toEqual({ source: 'loading' });
    expect(effectiveMtls(read(), root(pending))).toEqual({ source: 'loading' });
  });

  it('waits while the root namespace is still being found, not calling it a guess', () => {
    expect(effectiveMtls(read(), root(pending, false))).toEqual({ source: 'loading' });
  });

  it('still uses a mesh-wide policy that was found while another scope failed', () => {
    const partial = { items: [meshStrict], state: 'partial' as const };
    expect(effectiveMtls(read(), root(partial))).toEqual({
      source: 'mesh',
      policy: meshStrict,
      via: undefined,
    });
  });
});

describe('peerAuthPrecedence', () => {
  const wide = (name: string, created?: string) => ({
    attachmentKind: 'namespace',
    mtlsMode: 'STRICT',
    metadata: { name, ...(created ? { creationTimestamp: created } : {}) },
  });
  const list = (...items: ReturnType<typeof wide>[]) => ({ items, state: 'complete' as const });
  const older = wide('b', '2024-01-01T00:00:00Z');
  const newer = wide('a', '2025-01-01T00:00:00Z');

  it('says a newer duplicate is ignored for the older one', () => {
    expect(peerAuthPrecedence(newer, list(newer, older))).toEqual({
      state: 'ignored',
      oldest: older,
    });
  });

  it('says the oldest is in effect and names what it overrides', () => {
    expect(peerAuthPrecedence(older, list(newer, older))).toEqual({
      state: 'in-effect',
      ignored: [newer],
    });
  });

  it('does not judge while the other policies load or cannot be read', () => {
    expect(peerAuthPrecedence(older, { items: null, state: 'loading' })).toEqual({
      state: 'loading',
    });
    expect(peerAuthPrecedence(older, { items: [older], state: 'partial' })).toEqual({
      state: 'unconfirmed',
    });
    expect(peerAuthPrecedence(older, { items: null, state: 'unreadable' })).toEqual({
      state: 'unconfirmed',
    });
  });

  it('leaves a workload-specific policy out of it', () => {
    const selected = { ...older, attachmentKind: 'selector' };
    expect(peerAuthPrecedence(selected, list(newer, older))).toEqual({ state: 'not-applicable' });
  });
});

describe('namespaceWidePolicies order', () => {
  const wide = (name: string, created?: string) => ({
    attachmentKind: 'namespace',
    metadata: { name, ...(created ? { creationTimestamp: created } : {}) },
  });

  // istiod breaks a tie in creation time by name.
  it('orders policies created in the same second by name', () => {
    const same = '2025-01-01T00:00:00Z';
    expect(
      namespaceWidePolicies({ items: [wide('b', same), wide('a', same)], state: 'complete' }).map(
        p => p.metadata.name
      )
    ).toEqual(['a', 'b']);
  });

  // A comparator that returned 0 for a missing timestamp was not transitive,
  // so the result depended on the input order.
  it('puts a policy without a timestamp last, whatever the input order', () => {
    const x = wide('x');
    const y = wide('y', '2025-01-01T00:00:00Z');
    const z = wide('z', '2024-01-01T00:00:00Z');
    for (const items of [
      [x, y, z],
      [y, x, z],
      [z, x, y],
    ]) {
      expect(namespaceWidePolicies({ items, state: 'complete' }).map(p => p.metadata.name)).toEqual(
        ['z', 'y', 'x']
      );
    }
  });
});

describe('siblingsUnreadWhy', () => {
  it('names the settings only when they alone kept the other policies out', () => {
    expect(siblingsUnreadWhy(true)).toBe(
      'cluster settings limit the namespaces listed, so the other PeerAuthentications here are not read'
    );
    expect(siblingsUnreadWhy(false)).toBe('the other PeerAuthentications here could not be read');
  });
});
