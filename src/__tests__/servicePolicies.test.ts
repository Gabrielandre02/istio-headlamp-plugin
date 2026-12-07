import { describe, expect, it } from 'vitest';
import {
  policiesForService,
  PolicyLike,
  ServiceTarget,
  WaypointGateway,
  waypointUse,
} from '../lib/servicePolicies';

const ap = (
  namespace: string,
  attachmentKind: PolicyLike['attachmentKind'],
  targetRefs: PolicyLike['targetRefs'] = []
): PolicyLike => ({ metadata: { namespace }, attachmentKind, targetRefs });

const REVIEWS: ServiceTarget = {
  name: 'reviews',
  namespace: 'shop',
  rootNamespace: 'istio-system',
  waypoint: { name: 'shop-waypoint', namespace: 'shop', gatewayClassName: 'istio-waypoint' },
};

describe('policiesForService', () => {
  it('includes a policy targeting the Service', () => {
    const p = ap('shop', 'targetRef', [{ kind: 'Service', name: 'reviews' }]);
    expect(policiesForService([p], REVIEWS)).toEqual([p]);
  });

  it('includes a policy targeting the waypoint the Service uses', () => {
    const p = ap('shop', 'targetRef', [
      { kind: 'Gateway', group: 'gateway.networking.k8s.io', name: 'shop-waypoint' },
    ]);
    expect(policiesForService([p], REVIEWS)).toEqual([p]);
  });

  it('skips a waypoint policy when the Service has no waypoint', () => {
    const p = ap('shop', 'targetRef', [
      { kind: 'Gateway', group: 'gateway.networking.k8s.io', name: 'shop-waypoint' },
    ]);
    expect(policiesForService([p], { ...REVIEWS, waypoint: undefined })).toEqual([]);
  });

  it('includes a root policy targeting the waypoint GatewayClass', () => {
    const p = ap('istio-system', 'targetRef', [
      { group: 'gateway.networking.k8s.io', kind: 'GatewayClass', name: 'istio-waypoint' },
    ]);
    expect(policiesForService([p], REVIEWS)).toEqual([p]);
    expect(policiesForService([p], { ...REVIEWS, waypoint: undefined })).toEqual([]);
  });

  it('does not confuse another class or a non-root GatewayClass policy with this waypoint', () => {
    const otherClass = ap('istio-system', 'targetRef', [
      { group: 'gateway.networking.k8s.io', kind: 'GatewayClass', name: 'other' },
    ]);
    const local = ap('shop', 'targetRef', [
      { group: 'gateway.networking.k8s.io', kind: 'GatewayClass', name: 'istio-waypoint' },
    ]);
    expect(policiesForService([otherClass, local], REVIEWS)).toEqual([]);
  });

  it('takes a waypoint policy only from the waypoint namespace, as istiod does', () => {
    // A ref may not name another namespace; istiod skips it rather than follow it.
    const fromElsewhere = ap('legacy', 'targetRef', [
      {
        kind: 'Gateway',
        group: 'gateway.networking.k8s.io',
        name: 'shop-waypoint',
        namespace: 'shop',
      },
    ]);
    const emptyNamespace = ap('shop', 'targetRef', [
      { kind: 'Gateway', group: 'gateway.networking.k8s.io', name: 'shop-waypoint', namespace: '' },
    ]);
    expect(policiesForService([fromElsewhere, emptyNamespace], REVIEWS)).toEqual([emptyNamespace]);
  });

  it('skips a root GatewayClass policy while the root is not confirmed', () => {
    const p = ap('istio-system', 'targetRef', [
      { group: 'gateway.networking.k8s.io', kind: 'GatewayClass', name: 'istio-waypoint' },
    ]);
    expect(policiesForService([p], { ...REVIEWS, rootNamespace: '' })).toEqual([]);
  });

  it('includes namespace-wide and mesh-wide policies', () => {
    const local = ap('shop', 'namespace');
    const mesh = ap('istio-system', 'namespace');
    const other = ap('legacy', 'namespace');
    expect(policiesForService([local, mesh, other], REVIEWS)).toEqual([local, mesh]);
  });

  it('honours a custom root namespace', () => {
    const mesh = ap('mesh-root', 'namespace');
    expect(policiesForService([mesh], { ...REVIEWS, rootNamespace: 'mesh-root' })).toEqual([mesh]);
  });

  it('matches a Service ref with an empty namespace, as istiod does', () => {
    const p = ap('shop', 'targetRef', [{ kind: 'Service', name: 'reviews', namespace: '' }]);
    expect(policiesForService([p], REVIEWS)).toEqual([p]);
  });

  it('does not match a same-named Service in another namespace', () => {
    const p = ap('other', 'targetRef', [{ kind: 'Service', name: 'reviews' }]);
    expect(policiesForService([p], REVIEWS)).toEqual([]);
  });

  it('leaves selector-based policies to the Pod page', () => {
    expect(policiesForService([ap('shop', 'selector')], REVIEWS)).toEqual([]);
  });
});

describe('waypointUse', () => {
  const gateway = (
    over: {
      namespace?: string;
      waypointFor?: string;
      addresses?: unknown[];
      observedGeneration?: number;
      listeners?: unknown[];
    } = {}
  ): WaypointGateway => ({
    metadata: {
      name: 'shop-waypoint',
      namespace: over.namespace ?? 'shop',
      generation: 1,
      labels: over.waypointFor ? { 'istio.io/waypoint-for': over.waypointFor } : {},
    },
    jsonData: {
      spec: {
        gatewayClassName: 'istio-waypoint',
        listeners: (over.listeners ?? [{ name: 'mesh', port: 15008, protocol: 'HBONE' }]) as any,
      },
      status: {
        addresses: over.addresses ?? [{ value: '10.96.0.10' }],
        conditions: [
          { type: 'Programmed', status: 'True', observedGeneration: over.observedGeneration ?? 1 },
        ],
      },
    },
  });

  it('serves Services in its own namespace by default', () => {
    expect(waypointUse(gateway(), 'shop', {}, {})).toEqual({
      state: 'serves',
      gatewayClassName: 'istio-waypoint',
    });
  });

  it('is bypassed for a Service when it handles workload traffic only', () => {
    expect(waypointUse(gateway({ waypointFor: 'workload' }), 'shop', {}, {}).state).toBe(
      'bypassed'
    );
    expect(waypointUse(gateway({ waypointFor: 'all' }), 'shop', {}, {}).state).toBe('serves');
  });

  // "the named waypoint does not exist or has no address": traffic skips it.
  it('is bypassed without an address', () => {
    expect(waypointUse(gateway({ addresses: [] }), 'shop', {}, {})).toEqual({
      state: 'bypassed',
      reason: 'it has no address',
    });
  });

  it('cannot confirm an address from stale status', () => {
    expect(waypointUse(gateway({ observedGeneration: 0 }), 'shop', {}, {}).state).toBe(
      'unconfirmed'
    );
  });

  // Gateway API defaults allowedRoutes to the Gateway's own namespace.
  it('is bypassed by a Service in another namespace unless allowedRoutes admits it', () => {
    expect(waypointUse(gateway({ namespace: 'infra' }), 'shop', {}, {}).state).toBe('bypassed');
    const all = [
      { port: 15008, protocol: 'HBONE', allowedRoutes: { namespaces: { from: 'All' } } },
    ];
    expect(waypointUse(gateway({ namespace: 'infra', listeners: all }), 'shop', {}, {}).state).toBe(
      'serves'
    );
  });

  it('matches an allowedRoutes selector against the Service namespace labels', () => {
    const selector = [
      {
        port: 15008,
        protocol: 'HBONE',
        allowedRoutes: {
          namespaces: { from: 'Selector', selector: { matchLabels: { mesh: 'on' } } },
        },
      },
    ];
    const gw = gateway({ namespace: 'infra', listeners: selector });
    expect(waypointUse(gw, 'shop', { mesh: 'on' }, {}).state).toBe('serves');
    expect(waypointUse(gw, 'shop', { mesh: 'off' }, {}).state).toBe('bypassed');
    expect(waypointUse(gw, 'shop', null, {}).state).toBe('unconfirmed');
  });

  // istiod reads the HBONE listener only, and takes Same without one.
  it('reads allowedRoutes from the HBONE listener, not from another one', () => {
    // The other listener comes first, so picking the first one would be caught.
    const listeners = [
      { name: 'http', port: 80, protocol: 'HTTP', allowedRoutes: { namespaces: { from: 'All' } } },
      { name: 'mesh', port: 15008, protocol: 'HBONE' },
    ];
    expect(waypointUse(gateway({ namespace: 'infra', listeners }), 'shop', {}, {}).state).toBe(
      'bypassed'
    );
  });

  it('takes Same when there is no HBONE listener', () => {
    expect(waypointUse(gateway({ listeners: [] }), 'shop', {}, {}).state).toBe('serves');
    expect(waypointUse(gateway({ namespace: 'infra', listeners: [] }), 'shop', {}, {}).state).toBe(
      'bypassed'
    );
  });

  it('does not guess at matchExpressions', () => {
    const expressions = [
      {
        port: 15008,
        protocol: 'HBONE',
        allowedRoutes: {
          namespaces: { from: 'Selector', selector: { matchExpressions: [{ key: 'mesh' }] } },
        },
      },
    ];
    expect(
      waypointUse(gateway({ namespace: 'infra', listeners: expressions }), 'shop', {}, {}).state
    ).toBe('unconfirmed');
  });
});
