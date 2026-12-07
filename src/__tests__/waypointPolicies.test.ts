import { describe, expect, it } from 'vitest';
import { MeshRoot } from '../lib/policyScope';
import {
  GATEWAY_API_GROUP,
  policiesForWaypoint,
  policyListReaches,
  PolicyWithRefs,
  rootUnknownReason,
  TargetRefLike,
  waypointRefMatch,
  waypointRoot,
  WaypointTarget,
} from '../lib/waypointPolicies';

const policy = (namespace: string, targetRefs: TargetRefLike[], cluster?: string) => ({
  metadata: { namespace },
  targetRefs,
  ...(cluster ? { cluster } : {}),
});

const WAYPOINT: WaypointTarget = {
  name: 'shop-waypoint',
  namespace: 'shop',
  gatewayClassName: 'istio-waypoint',
};
const ROOT: MeshRoot = { state: 'known', namespace: 'istio-system' };

const gatewayRef = (name = 'shop-waypoint', extra: Partial<TargetRefLike> = {}): TargetRefLike => ({
  group: GATEWAY_API_GROUP,
  kind: 'Gateway',
  name,
  ...extra,
});
const classRef = (name = 'istio-waypoint', extra: Partial<TargetRefLike> = {}): TargetRefLike => ({
  group: GATEWAY_API_GROUP,
  kind: 'GatewayClass',
  name,
  ...extra,
});

const attachedOf = <P extends PolicyWithRefs>(
  policies: P[],
  waypoint = WAYPOINT,
  root: MeshRoot = ROOT
) => policiesForWaypoint(policies, waypoint, root).attached;

describe('waypointRefMatch', () => {
  it('matches a Gateway ref only from the waypoint namespace', () => {
    expect(waypointRefMatch(gatewayRef(), 'shop', WAYPOINT)).toBe('gateway');
    expect(waypointRefMatch(gatewayRef(), 'legacy', WAYPOINT)).toBeUndefined();
    // istiod skips a ref naming another namespace, whatever the policy's.
    expect(
      waypointRefMatch(gatewayRef('shop-waypoint', { namespace: 'shop' }), 'legacy', WAYPOINT)
    ).toBeUndefined();
    expect(
      waypointRefMatch(gatewayRef('shop-waypoint', { namespace: 'legacy' }), 'shop', WAYPOINT)
    ).toBeUndefined();
  });

  it('treats an empty ref namespace as the policy namespace', () => {
    expect(waypointRefMatch(gatewayRef('shop-waypoint', { namespace: '' }), 'shop', WAYPOINT)).toBe(
      'gateway'
    );
  });

  it('matches a Gateway ref by name and Gateway API group', () => {
    expect(waypointRefMatch(gatewayRef('other'), 'shop', WAYPOINT)).toBeUndefined();
    expect(
      waypointRefMatch(
        gatewayRef('shop-waypoint', { group: 'networking.istio.io' }),
        'shop',
        WAYPOINT
      )
    ).toBeUndefined();
  });

  it('matches a GatewayClass ref by the waypoint class and group, whatever its namespace', () => {
    expect(waypointRefMatch(classRef(), 'istio-system', WAYPOINT)).toBe('gateway-class');
    // The root check is the caller's: the match alone does not depend on it.
    expect(waypointRefMatch(classRef(), 'shop', WAYPOINT)).toBe('gateway-class');
    expect(waypointRefMatch(classRef('istio'), 'istio-system', WAYPOINT)).toBeUndefined();
    expect(
      waypointRefMatch(classRef('istio-waypoint', { group: undefined }), 'istio-system', WAYPOINT)
    ).toBeUndefined();
    expect(
      waypointRefMatch(classRef(), 'istio-system', { ...WAYPOINT, gatewayClassName: undefined })
    ).toBeUndefined();
  });

  it('matches only the istio-waypoint class, as istiod does, whatever the Gateway class', () => {
    // A Service may name a Gateway of another class with use-waypoint; istiod
    // runs no such Gateway as a waypoint, so no GatewayClass ref reaches it.
    const ingress = { ...WAYPOINT, gatewayClassName: 'istio' };
    expect(waypointRefMatch(classRef('istio'), 'istio-system', ingress)).toBeUndefined();
    expect(waypointRefMatch(classRef(), 'istio-system', ingress)).toBeUndefined();
  });

  it('ignores other kinds', () => {
    expect(
      waypointRefMatch({ kind: 'Service', name: 'shop-waypoint' }, 'shop', WAYPOINT)
    ).toBeUndefined();
  });
});

describe('policiesForWaypoint', () => {
  it('lists a policy on the waypoint Gateway', () => {
    const p = policy('shop', [gatewayRef()]);
    expect(attachedOf([p])).toEqual([{ policy: p, viaClass: false }]);
  });

  it('lists a root policy on the waypoint GatewayClass', () => {
    const p = policy('istio-system', [classRef()]);
    expect(attachedOf([p])).toEqual([{ policy: p, viaClass: true }]);
  });

  it('leaves out a GatewayClass policy outside the root namespace', () => {
    expect(attachedOf([policy('shop', [classRef()])])).toEqual([]);
  });

  it('leaves out a root policy on another GatewayClass', () => {
    expect(attachedOf([policy('istio-system', [classRef('istio')])])).toEqual([]);
  });

  it('honours a custom mesh root namespace', () => {
    const custom = policy('mesh-root', [classRef()]);
    const istioSystem = policy('istio-system', [classRef()]);
    expect(
      attachedOf([custom, istioSystem], WAYPOINT, { state: 'known', namespace: 'mesh-root' })
    ).toEqual([{ policy: custom, viaClass: true }]);
  });

  it('keeps a GatewayClass policy unconfirmed while the root is not known', () => {
    const direct = policy('shop', [gatewayRef()]);
    const viaClass = policy('istio-system', [classRef()]);
    const unrelated = policy('istio-system', [classRef('istio')]);
    for (const root of [{ state: 'unknown' }, { state: 'loading' }] as MeshRoot[]) {
      expect(policiesForWaypoint([direct, viaClass, unrelated], WAYPOINT, root)).toEqual({
        attached: [{ policy: direct, viaClass: false }],
        unconfirmed: [viaClass],
      });
    }
  });

  it('lists a policy once when several refs reach the waypoint', () => {
    const both = policy('istio-system', [classRef(), gatewayRef()]);
    const twice = policy('shop', [gatewayRef(), gatewayRef()]);
    const directAndClass = policy('shop', [gatewayRef(), classRef()]);
    expect(attachedOf([both, twice, directAndClass])).toEqual([
      { policy: both, viaClass: true },
      { policy: twice, viaClass: false },
      { policy: directAndClass, viaClass: false },
    ]);
    // A direct ref needs no root, so it stays attached when the root is unknown.
    expect(policiesForWaypoint([directAndClass], WAYPOINT, { state: 'unknown' })).toEqual({
      attached: [{ policy: directAndClass, viaClass: false }],
      unconfirmed: [],
    });
  });

  it('keeps policies to their own cluster', () => {
    const here = policy('istio-system', [classRef()], 'a');
    const there = policy('istio-system', [classRef()], 'b');
    const thereDirect = policy('shop', [gatewayRef()], 'b');
    expect(attachedOf([here, there, thereDirect], { ...WAYPOINT, cluster: 'a' })).toEqual([
      { policy: here, viaClass: true },
    ]);
    expect(
      policiesForWaypoint([there], { ...WAYPOINT, cluster: 'a' }, { state: 'unknown' }).unconfirmed
    ).toEqual([]);
  });

  it('matches across a missing cluster name, as with one cluster', () => {
    const p = policy('istio-system', [classRef()], 'a');
    expect(attachedOf([p])).toEqual([{ policy: p, viaClass: true }]);
  });
});

describe('waypointRoot', () => {
  const known: MeshRoot = { state: 'known', namespace: 'mesh-root' };
  const one = { clusters: 1, discoveryLimited: false };

  it('takes the mesh config root with one cluster and discovery not limited', () => {
    expect(waypointRoot(known, one)).toEqual(known);
    expect(waypointRoot({ state: 'loading' }, one)).toEqual({ state: 'loading' });
  });

  it('counts the root as unknown with several clusters, whose roots may differ', () => {
    expect(waypointRoot(known, { ...one, clusters: 2 })).toEqual({ state: 'unknown' });
  });

  // Settings that list only some namespaces can hide istiod, leaving
  // istio-system as the root only by default.
  it('counts the root as unknown when settings may hide istiod', () => {
    expect(waypointRoot(known, { ...one, discoveryLimited: true })).toEqual({ state: 'unknown' });
  });

  it('says why the root is not known', () => {
    expect(rootUnknownReason(known, { ...one, clusters: 2 })).toBe(
      'is not read per cluster while several clusters are selected'
    );
    expect(rootUnknownReason(known, { ...one, discoveryLimited: true })).toBe(
      'cannot be confirmed: cluster settings limit the namespaces listed, and no running istiod is among them'
    );
    expect(rootUnknownReason({ state: 'loading' }, one)).toBe('is still being read');
    expect(rootUnknownReason({ state: 'unknown' }, one)).toBe('could not be confirmed');
  });
});

describe('policyListReaches', () => {
  const root: MeshRoot = { state: 'known', namespace: 'istio-system' };
  const shop = { namespace: 'shop' };
  const listed = (...names: string[]) => ({ listed: names.map(name => ({ name })) });

  it('reaches every policy when the settings limit no namespace', () => {
    expect(policyListReaches(shop, root, null)).toBe(true);
    expect(policyListReaches(shop, { state: 'unknown' }, null)).toBe(true);
  });

  it('reaches them when the waypoint namespace and the root are both listed', () => {
    expect(policyListReaches(shop, root, listed('shop', 'istio-system'))).toBe(true);
  });

  it('falls short when the settings leave out the root or the waypoint namespace', () => {
    expect(policyListReaches(shop, root, listed('shop'))).toBe(false);
    expect(policyListReaches(shop, root, listed('istio-system'))).toBe(false);
  });

  it('falls short when the root or the listed namespaces are not known', () => {
    expect(policyListReaches(shop, { state: 'unknown' }, listed('shop', 'istio-system'))).toBe(
      false
    );
    expect(policyListReaches(shop, root, { listed: null })).toBe(false);
  });

  it("counts only the waypoint's own cluster's namespaces", () => {
    const scope = {
      listed: [
        { name: 'shop', cluster: 'a' },
        { name: 'istio-system', cluster: 'b' },
      ],
    };
    expect(policyListReaches({ namespace: 'shop', cluster: 'a' }, root, scope)).toBe(false);
  });
});
