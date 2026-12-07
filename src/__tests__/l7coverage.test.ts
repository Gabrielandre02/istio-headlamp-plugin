import { describe, expect, it } from 'vitest';
import { l7Requirements } from '../lib/analyze';
import {
  isDryRun,
  istiodTrustDomainSupport,
  L7Inputs,
  L7Subject,
  resolveL7Coverage,
  waypointAdmits,
  waypointClassOf,
  waypointHandles,
} from '../lib/l7decision';
import { enforcementLabel } from '../lib/l7label';
import { AuthorizationRule } from '../resources/types';
import { unreadable, withDefaultTag, withoutDefaultTag } from './injectorFixtures';

/**
 * The cases that decide whether this plugin can be trusted for a security
 * question. The happy path was never the risk: a wrong "enforced" is worse
 * than no answer, because nobody looks again after being reassured.
 */

const waypoint = (
  name: string,
  namespace: string,
  uid = `${namespace}/${name}`,
  labels: Record<string, string> = {}
) => ({
  metadata: { name, namespace, uid, labels, generation: 1 },
  jsonData: {
    status: {
      addresses: [{ value: `${name}.${namespace}.svc.cluster.local` }],
      conditions: [{ type: 'Programmed', status: 'True', observedGeneration: 1 }],
    },
  },
});

const service = (name: string, namespace: string, labels: Record<string, string> = {}) => ({
  metadata: { name, namespace, labels },
});

/**
 * A Pod as the API returns it. One without a sidecar carries the annotation
 * Istio adds once it enrolls the Pod in ambient, as shop/reviews does on kind;
 * pass `enrolled: false` for one it has not enrolled.
 */
const selectedPod = (
  name: string,
  namespace: string,
  labels: Record<string, string> = { app: 'reviews' },
  containers: Array<{ name: string }> = [],
  enrolled = containers.length === 0
) => ({
  metadata: {
    name,
    namespace,
    labels,
    ...(enrolled ? { annotations: { 'ambient.istio.io/redirection': 'enabled' } } : {}),
  },
  jsonData: { spec: { containers } },
});

const namespace = (name: string, labels: Record<string, string> = {}) => ({
  metadata: { name, labels },
});

const READY: L7Inputs = {
  ambientEnabled: true,
  loading: false,
  waypoints: [waypoint('shop-waypoint', 'shop')],
  gateways: [waypoint('shop-waypoint', 'shop')],
  namespaces: [namespace('shop', { 'istio.io/dataplane-mode': 'ambient' })],
  services: [service('reviews', 'shop', { 'istio.io/use-waypoint': 'shop-waypoint' })],
  rootNamespace: 'istio-system',
  pods: [selectedPod('reviews', 'shop')],
  podsComplete: true,
  gatewayClasses: [],
};

/** A namespace whose pods get sidecars, in a cluster that also runs ztunnel. */
const SIDECAR_NS = [namespace('shop', { 'istio-injection': 'enabled' })];

const policy = (over: Partial<L7Subject> = {}): L7Subject => ({
  metadata: { namespace: 'shop' },
  l7Requirements: ['rules[0].to[0].operation.methods'],
  targetRefs: [{ kind: 'Service', name: 'reviews' }],
  attachmentKind: 'targetRef',
  ...over,
});

describe('resolveL7Coverage', () => {
  it('classifies a selector-based policy with no L7 requirements as L4', () => {
    expect(
      resolveL7Coverage(
        policy({ l7Requirements: [], attachmentKind: 'selector', targetRefs: [] }),
        READY
      ).state
    ).toBe('l4');
  });

  it('covers a Service targetRef whose waypoint actually exists', () => {
    const result = resolveL7Coverage(policy(), READY);
    expect(result.state).toBe('covered');
    expect(result).toMatchObject({ through: 'waypoint', via: ['shop-waypoint'] });
  });

  it('does not claim coverage when a named waypoint has no address', () => {
    const unaddressed = {
      ...waypoint('shop-waypoint', 'shop'),
      jsonData: {
        status: { addresses: [], conditions: [{ type: 'Programmed', status: 'False' }] },
      },
    };
    expect(resolveL7Coverage(policy(), { ...READY, waypoints: [unaddressed] }).state).toBe(
      'unknown'
    );
  });

  it('accepts a programmed Gateway condition for the current generation', () => {
    const result = resolveL7Coverage(
      policy({
        targetRefs: [{ kind: 'Gateway', group: 'gateway.networking.k8s.io', name: 'shop-ingress' }],
      }),
      { ...READY, gateways: [waypoint('shop-ingress', 'shop')], waypoints: [] }
    );
    expect(result).toMatchObject({ state: 'covered', through: 'gateway' });
  });

  it('does not accept a Programmed condition from an older generation', () => {
    const fresh = waypoint('shop-ingress', 'shop');
    const stale = {
      ...fresh,
      metadata: { ...fresh.metadata, generation: 2 },
    };
    expect(
      resolveL7Coverage(
        policy({
          targetRefs: [
            { kind: 'Gateway', group: 'gateway.networking.k8s.io', name: 'shop-ingress' },
          ],
        }),
        {
          ...READY,
          gateways: [stale],
          waypoints: [],
        }
      ).state
    ).toBe('unknown');
  });

  it.each(['False', 'Unknown'] as const)('does not accept Programmed=%s for a Gateway', status => {
    const ready = waypoint('shop-ingress', 'shop');
    const unprogrammed = {
      ...ready,
      jsonData: {
        status: {
          addresses: [{ value: 'shop-ingress.shop.svc.cluster.local' }],
          conditions: [{ type: 'Programmed', status, observedGeneration: 1 }],
        },
      },
    };
    expect(
      resolveL7Coverage(
        policy({
          targetRefs: [
            { kind: 'Gateway', group: 'gateway.networking.k8s.io', name: 'shop-ingress' },
          ],
        }),
        {
          ...READY,
          gateways: [unprogrammed],
          waypoints: [],
        }
      ).state
    ).toBe('unknown');
  });

  it.each([
    ['metadata.generation', { generation: undefined }, { observedGeneration: 1 }],
    ['observedGeneration', { generation: 1 }, { observedGeneration: undefined }],
  ] as const)('returns unknown when Gateway %s is unavailable', (_field, metadata, condition) => {
    const ready = waypoint('shop-ingress', 'shop');
    const incomplete = {
      ...ready,
      metadata: { ...ready.metadata, ...metadata },
      jsonData: {
        status: {
          addresses: [{ value: 'shop-ingress.shop.svc.cluster.local' }],
          conditions: [{ type: 'Programmed', status: 'True', ...condition }],
        },
      },
    };
    expect(
      resolveL7Coverage(
        policy({
          targetRefs: [
            { kind: 'Gateway', group: 'gateway.networking.k8s.io', name: 'shop-ingress' },
          ],
        }),
        {
          ...READY,
          gateways: [incomplete],
          waypoints: [],
        }
      ).state
    ).toBe('unknown');
  });

  /* ------------------------------ not knowing ------------------------------ */

  it('refuses to answer while the mesh state is still loading', () => {
    const result = resolveL7Coverage(policy(), { ...READY, loading: true });
    expect(result.state).toBe('unknown');
  });

  it('refuses to answer when Services cannot be read', () => {
    const result = resolveL7Coverage(policy(), { ...READY, services: null });
    expect(result.state).toBe('unknown');
  });

  it('refuses to answer when Namespaces cannot be read', () => {
    const result = resolveL7Coverage(policy(), { ...READY, namespaces: null });
    expect(result.state).toBe('unknown');
  });

  it('does not call a Gateway target missing when the Gateway list was denied', () => {
    const result = resolveL7Coverage(
      policy({
        targetRefs: [
          { kind: 'Gateway', group: 'gateway.networking.k8s.io', name: 'shop-waypoint' },
        ],
      }),
      { ...READY, gateways: [], waypoints: [], gatewayUnknown: true }
    );
    expect(result.state).toBe('unknown');
  });

  it('does not call a Service unenforced while the Gateway list is loading', () => {
    const result = resolveL7Coverage(policy(), {
      ...READY,
      gateways: [],
      waypoints: [],
      gatewayLoading: true,
    });
    expect(result.state).toBe('unknown');
  });

  it('names an invalid targetRef even when the Gateway list was denied', () => {
    const result = resolveL7Coverage(
      policy({ targetRefs: [{ kind: 'Service', name: 'reviews', namespace: 'other' }] }),
      { ...READY, gateways: [], waypoints: [], gatewayUnknown: true }
    );
    expect(result).toMatchObject({
      state: 'unknown',
      reason: expect.stringContaining('invalid resource references'),
    });
  });

  // istiod treats an empty ref namespace as unset, as the Waypoints and Service
  // pages do; the CRD allows only that or nothing.
  it('reads an empty targetRef namespace as the policy namespace', () => {
    for (const ref of [
      { kind: 'Service', name: 'reviews' },
      { kind: 'Gateway', group: 'gateway.networking.k8s.io', name: 'shop-waypoint' },
    ]) {
      const unset = resolveL7Coverage(policy({ targetRefs: [ref] }), READY);
      expect(unset.state).not.toBe('unknown');
      expect(resolveL7Coverage(policy({ targetRefs: [{ ...ref, namespace: '' }] }), READY)).toEqual(
        unset
      );
    }
  });

  /* --------------------------- attachment is king --------------------------- */

  // A waypoint only enforces what a targetRef attaches to it. Reading the
  // namespace's use-waypoint label for a selector policy reported a waypoint
  // that never sees the policy.
  it('does not credit a waypoint for a selector-based policy', () => {
    const result = resolveL7Coverage(policy({ attachmentKind: 'selector', targetRefs: [] }), READY);
    expect(result.state).toBe('ztunnel-denies');
    expect(result).toMatchObject({ reason: expect.stringContaining('workload selector') });
  });

  it('does not credit a waypoint for a namespace-wide policy', () => {
    const result = resolveL7Coverage(policy({ attachmentKind: 'namespace', targetRefs: [] }), {
      ...READY,
      namespaces: [
        namespace('shop', {
          'istio.io/dataplane-mode': 'ambient',
          'istio.io/use-waypoint': 'shop-waypoint',
        }),
      ],
    });
    expect(result.state).toBe('ztunnel-denies');
  });

  // A mesh-wide policy in the root namespace still has no targetRef, so it is
  // ztunnel's too; it must not pick up istio-system's own waypoint label.
  it('treats a root-namespace mesh-wide policy as ztunnel enforced', () => {
    const result = resolveL7Coverage(
      policy({
        metadata: { namespace: 'istio-system' },
        attachmentKind: 'namespace',
        targetRefs: [],
      }),
      {
        ...READY,
        namespaces: [namespace('istio-system', { 'istio.io/use-waypoint': 'shop-waypoint' })],
      }
    );
    // Mesh-wide, so this holds for ambient workloads; sidecars enforce it themselves.
    expect(result).toMatchObject({ state: 'ztunnel-denies', scope: 'mesh' });
  });

  /* ------------------------- labels are not evidence ------------------------- */

  it('does not report a waypoint that no Gateway backs', () => {
    const result = resolveL7Coverage(policy(), {
      ...READY,
      waypoints: [],
      services: [service('reviews', 'shop', { 'istio.io/use-waypoint': 'typo-waypoint' })],
    });
    expect(result.state).toBe('dangling');
    expect(result).toMatchObject({ missing: ['shop/typo-waypoint'] });
  });

  // A targetRef is how a policy reaches a waypoint, so a Service with none
  // leaves it bound to nothing. istiod does not pass it to ztunnel either, so
  // the traffic is unpoliced rather than denied.
  it('leaves the policy unenforced when the targeted Service has no waypoint', () => {
    const result = resolveL7Coverage(policy(), {
      ...READY,
      services: [service('reviews', 'shop')],
    });
    expect(result).toMatchObject({ state: 'unenforced', services: ['shop/reviews'] });
  });

  it('reports a Service targetRef that resolves to nothing as dangling', () => {
    const result = resolveL7Coverage(policy({ targetRefs: [{ name: 'gone' }] }), READY);
    expect(result.state).toBe('dangling');
    expect(result).toMatchObject({ targetKind: 'Service', missing: ['shop/gone'] });
  });

  it('does not report coverage when only one of multiple Service targets exists', () => {
    const result = resolveL7Coverage(
      policy({
        targetRefs: [
          { kind: 'Service', name: 'reviews' },
          { kind: 'Service', name: 'missing' },
        ],
      }),
      READY
    );
    expect(result).toMatchObject({
      state: 'dangling',
      missing: ['shop/missing'],
      targetKind: 'Service',
    });
  });

  it('does not send an L4 Service targetRef without a waypoint to ztunnel', () => {
    const result = resolveL7Coverage(policy({ l7Requirements: [] }), {
      ...READY,
      services: [service('reviews', 'shop')],
    });
    expect(result).toMatchObject({ state: 'unenforced', services: ['shop/reviews'] });
  });

  it('keeps an L4 Service targetRef on its waypoint when one is available', () => {
    expect(resolveL7Coverage(policy({ l7Requirements: [] }), READY)).toMatchObject({
      state: 'covered',
      through: 'waypoint',
    });
  });

  it('does not match a targetRef from another namespace against the local Service', () => {
    const result = resolveL7Coverage(
      policy({ targetRefs: [{ kind: 'Service', name: 'reviews', namespace: 'other' }] }),
      READY
    );
    expect(result.state).toBe('unknown');
  });

  // A waypoint that only handles workload traffic is never bound to the
  // Service, so the policy binds to nothing even though the label is valid.
  it('does not credit a workload-only waypoint for a Service targetRef', () => {
    const result = resolveL7Coverage(policy(), {
      ...READY,
      waypoints: [
        waypoint('shop-waypoint', 'shop', undefined, { 'istio.io/waypoint-for': 'workload' }),
      ],
    });
    // Service traffic never reaches a workload-only waypoint, so the targetRef
    // lands on nothing -- and a targetRef policy is not passed to ztunnel.
    expect(result).toMatchObject({
      state: 'unenforced',
      services: ['shop/reviews'],
      incompatibleWaypoints: ['shop/shop-waypoint'],
    });
  });

  it('credits a waypoint that handles all traffic', () => {
    const result = resolveL7Coverage(policy(), {
      ...READY,
      waypoints: [waypoint('shop-waypoint', 'shop', undefined, { 'istio.io/waypoint-for': 'all' })],
    });
    expect(result.state).toBe('covered');
  });

  /* ------------------------------ mixed targets ------------------------------ */

  // Half covered is not covered: the uncovered half is where traffic drops.
  it('does not report covered when only some targets have a live waypoint', () => {
    const result = resolveL7Coverage(
      policy({
        targetRefs: [
          { kind: 'Service', name: 'reviews' },
          { kind: 'Service', name: 'orders' },
        ],
      }),
      {
        ...READY,
        services: [
          service('reviews', 'shop', { 'istio.io/use-waypoint': 'shop-waypoint' }),
          service('orders', 'shop'),
        ],
      }
    );
    // Only the unenrolled Service is listed: the enrolled one is covered, and
    // naming it would send the reader hunting through a Service that is fine.
    expect(result.state).not.toBe('covered');
    expect(result).toMatchObject({ state: 'unenforced', services: ['shop/orders'] });
  });

  it('does not credit a waypoint the Service explicitly opted out of', () => {
    const result = resolveL7Coverage(policy(), {
      ...READY,
      services: [service('reviews', 'shop', { 'istio.io/use-waypoint': 'none' })],
    });
    expect(result).toMatchObject({ state: 'unenforced', services: ['shop/reviews'] });
  });

  it('names every Service that bypasses enforcement for different reasons', () => {
    const result = resolveL7Coverage(
      policy({
        targetRefs: [
          { kind: 'Service', name: 'reviews' },
          { kind: 'Service', name: 'orders' },
          { kind: 'Service', name: 'catalog' },
        ],
      }),
      {
        ...READY,
        waypoints: [
          waypoint('shop-waypoint', 'shop', undefined, { 'istio.io/waypoint-for': 'workload' }),
        ],
        services: [
          service('reviews', 'shop', { 'istio.io/use-waypoint': 'shop-waypoint' }),
          service('orders', 'shop', { 'istio.io/use-waypoint': 'none' }),
          service('catalog', 'shop'),
        ],
      }
    );
    expect(result).toMatchObject({
      state: 'unenforced',
      services: ['shop/reviews', 'shop/orders', 'shop/catalog'],
      incompatibleWaypoints: ['shop/shop-waypoint'],
    });
  });

  /* -------------------------------- gateways -------------------------------- */

  it('accepts an ingress Gateway as terminating L7 itself', () => {
    const result = resolveL7Coverage(
      policy({
        targetRefs: [{ kind: 'Gateway', group: 'gateway.networking.k8s.io', name: 'shop-ingress' }],
      }),
      { ...READY, gateways: [waypoint('shop-ingress', 'shop', 'gw-uid')], waypoints: [] }
    );
    expect(result).toMatchObject({ state: 'covered', through: 'gateway' });
  });

  // pkg/config/model.go reads a missing group as core, which no Gateway is.
  it('does not match a Gateway targetRef with no group', () => {
    const result = resolveL7Coverage(
      policy({ targetRefs: [{ kind: 'Gateway', name: 'shop-ingress' }] }),
      READY
    );
    expect(result.state === 'unknown' && result.reason).toContain('invalid resource references');
  });

  it('reports a Gateway targetRef pointing at nothing as dangling', () => {
    const result = resolveL7Coverage(
      policy({
        targetRefs: [{ kind: 'Gateway', group: 'gateway.networking.k8s.io', name: 'missing-gw' }],
      }),
      READY
    );
    expect(result).toMatchObject({ state: 'dangling', targetKind: 'Gateway' });
  });

  // A Gateway in a namespace the cluster settings leave out was never read. A
  // Gateway ref names the policy's own namespace, opened here by its URL.
  it('cannot tell a missing Gateway from one the cluster settings hide', () => {
    const target = policy({
      targetRefs: [{ kind: 'Gateway', group: 'gateway.networking.k8s.io', name: 'gw' }],
    });
    expect(
      resolveL7Coverage(target, { ...READY, namespaceListed: ns => ns !== 'shop' })
    ).toMatchObject({
      state: 'unknown',
      reason: 'shop/gw is in a namespace that cluster settings leave out',
    });
    // Listed and still not found, it is dangling.
    expect(resolveL7Coverage(target, READY)).toMatchObject({ state: 'dangling' });
  });

  // Cluster b's Gateway of the same name is another mesh's and proves nothing.
  it("does not take another cluster's Gateway for the policy's own", () => {
    const target = policy({
      cluster: 'a',
      targetRefs: [{ kind: 'Gateway', group: 'gateway.networking.k8s.io', name: 'gw' }],
    });
    const elsewhere = { ...waypoint('gw', 'shop', 'b-gw'), cluster: 'b' };
    expect(
      resolveL7Coverage(target, {
        ...READY,
        gateways: [elsewhere],
        waypoints: [elsewhere],
        namespaceListed: ns => ns !== 'shop',
      })
    ).toMatchObject({ state: 'unknown' });
    const here = { ...waypoint('gw', 'shop', 'a-gw'), cluster: 'a' };
    expect(
      resolveL7Coverage(target, { ...READY, gateways: [here], waypoints: [here] })
    ).toMatchObject({ state: 'covered' });
  });

  it("does not take another cluster's waypoint for the Service's own", () => {
    const services = [
      service('reviews', 'shop', {
        'istio.io/use-waypoint': 'wp',
        'istio.io/use-waypoint-namespace': 'infra',
      }),
    ];
    const elsewhere = { ...waypoint('wp', 'infra', 'b-wp'), cluster: 'b' };
    expect(
      resolveL7Coverage(policy({ cluster: 'a' }), {
        ...READY,
        services,
        waypoints: [elsewhere],
        gateways: [elsewhere],
        namespaceListed: ns => ns !== 'infra',
      })
    ).toMatchObject({ state: 'unknown' });
  });

  // A typo in a listed namespace is certain; a hidden waypoint must not hide it.
  it('reports a waypoint missing from a listed namespace before a hidden one', () => {
    const targets = policy({
      targetRefs: [
        { kind: 'Service', name: 'reviews' },
        { kind: 'Service', name: 'ratings' },
      ],
    });
    const services = [
      service('reviews', 'shop', { 'istio.io/use-waypoint': 'wp-typo' }),
      service('ratings', 'shop', {
        'istio.io/use-waypoint': 'wp',
        'istio.io/use-waypoint-namespace': 'infra',
      }),
    ];
    const hidden = (ns: string) => ns !== 'infra';
    expect(
      resolveL7Coverage(targets, { ...READY, waypoints: [], services, namespaceListed: hidden })
    ).toMatchObject({ state: 'dangling', missing: ['shop/wp-typo'] });
  });

  it('names several hidden waypoints in the plural', () => {
    const services = ['wp1', 'wp2'].map((wp, i) =>
      service(`svc${i}`, 'shop', {
        'istio.io/use-waypoint': wp,
        'istio.io/use-waypoint-namespace': 'infra',
      })
    );
    const targets = policy({
      targetRefs: [
        { kind: 'Service', name: 'svc0' },
        { kind: 'Service', name: 'svc1' },
      ],
    });
    expect(
      resolveL7Coverage(targets, {
        ...READY,
        waypoints: [],
        services,
        namespaceListed: ns => ns !== 'infra',
      })
    ).toMatchObject({
      state: 'unknown',
      reason: 'infra/wp1, infra/wp2 are in a namespace that cluster settings leave out',
    });
  });

  // Another cluster's namespace of the same name carries other labels.
  it("reads the policy's namespace in the policy's own cluster", () => {
    const here = {
      ...namespace('shop', { 'istio.io/use-waypoint': 'shop-waypoint' }),
      cluster: 'a',
    };
    const elsewhere = { ...namespace('shop'), cluster: 'b' };
    const result = resolveL7Coverage(policy({ cluster: 'a' }), {
      ...READY,
      namespaces: [elsewhere, here],
      services: [service('reviews', 'shop')],
    });
    expect(result).toMatchObject({ state: 'covered', through: 'waypoint' });
  });

  // With one cluster, either side may carry no cluster name.
  it('matches a Gateway when either side has no cluster name', () => {
    const target = policy({
      targetRefs: [{ kind: 'Gateway', group: 'gateway.networking.k8s.io', name: 'gw' }],
    });
    const named = { ...waypoint('gw', 'shop', 'a-gw'), cluster: 'a' };
    expect(resolveL7Coverage(target, { ...READY, gateways: [named] })).toMatchObject({
      state: 'covered',
    });
    const unnamed = waypoint('gw', 'shop', 'gw');
    expect(
      resolveL7Coverage({ ...target, cluster: 'a' }, { ...READY, gateways: [unnamed] })
    ).toMatchObject({ state: 'covered' });
  });

  it('cannot tell a missing waypoint from one the cluster settings hide', () => {
    const services = [
      service('reviews', 'shop', {
        'istio.io/use-waypoint': 'wp',
        'istio.io/use-waypoint-namespace': 'infra',
      }),
    ];
    const result = resolveL7Coverage(policy(), {
      ...READY,
      waypoints: [],
      services,
      namespaceListed: ns => ns !== 'infra',
    });
    expect(result).toMatchObject({ state: 'unknown' });
    expect(resolveL7Coverage(policy(), { ...READY, waypoints: [], services })).toMatchObject({
      state: 'dangling',
      missing: ['infra/wp'],
    });
  });

  // pilot/pkg/serviceregistry/ambient/waypoints.go refuses a Service from a
  // namespace the waypoint's HBONE listener does not admit; Same by default.
  describe('a waypoint in another namespace', () => {
    const services = [
      service('reviews', 'shop', {
        'istio.io/use-waypoint': 'wp',
        'istio.io/use-waypoint-namespace': 'infra',
      }),
    ];
    const admitting = (namespaces: Record<string, unknown>) => {
      const wp = waypoint('wp', 'infra');
      return {
        ...wp,
        jsonData: {
          ...wp.jsonData,
          spec: { listeners: [{ protocol: 'HBONE', port: 15008, allowedRoutes: { namespaces } }] },
        },
      };
    };
    const coverageWith = (wp: ReturnType<typeof waypoint>) =>
      resolveL7Coverage(policy(), { ...READY, waypoints: [wp], services });

    it('does not cover a Service the waypoint does not admit', () => {
      expect(coverageWith(waypoint('wp', 'infra'))).toMatchObject({
        state: 'unenforced',
        services: ['shop/reviews'],
        refusingWaypoints: ['infra/wp'],
      });
    });

    it('covers one it admits', () => {
      expect(coverageWith(admitting({ from: 'All' }))).toMatchObject({ state: 'covered' });
      expect(
        coverageWith(
          admitting({
            from: 'Selector',
            selector: { matchLabels: { 'istio.io/dataplane-mode': 'ambient' } },
          })
        )
      ).toMatchObject({ state: 'covered' });
    });

    it('cannot tell for a selector with expressions', () => {
      const result = coverageWith(
        admitting({ from: 'Selector', selector: { matchExpressions: [{}] } })
      );
      expect(result.state === 'unknown' && result.reason).toBe(
        'whether infra/wp allows Services from namespace shop is not known'
      );
    });
  });

  // A target with no waypoint is unenforced for certain; an open one must
  // not turn that into "not known".
  it('reports a target with no waypoint beside one it cannot tell for', () => {
    const wp = waypoint('wp', 'infra');
    const open = {
      ...wp,
      jsonData: {
        ...wp.jsonData,
        spec: {
          listeners: [
            {
              protocol: 'HBONE',
              port: 15008,
              allowedRoutes: {
                namespaces: { from: 'Selector', selector: { matchExpressions: [{}] } },
              },
            },
          ],
        },
      },
    };
    const result = resolveL7Coverage(
      policy({
        targetRefs: [
          { kind: 'Service', name: 'reviews' },
          { kind: 'Service', name: 'ratings' },
        ],
      }),
      {
        ...READY,
        waypoints: [open],
        services: [
          service('reviews', 'shop', {
            'istio.io/use-waypoint': 'wp',
            'istio.io/use-waypoint-namespace': 'infra',
          }),
          service('ratings', 'shop', { 'istio.io/use-waypoint': 'none' }),
        ],
      }
    );
    expect(result).toMatchObject({ state: 'unenforced', services: ['shop/ratings'] });
  });

  it('does not report all Gateway targets covered when one is missing', () => {
    const result = resolveL7Coverage(
      policy({
        targetRefs: [
          { kind: 'Gateway', group: 'gateway.networking.k8s.io', name: 'shop-ingress' },
          { kind: 'Gateway', group: 'gateway.networking.k8s.io', name: 'missing-gw' },
        ],
      }),
      { ...READY, gateways: [waypoint('shop-ingress', 'shop', 'gw-uid')], waypoints: [] }
    );
    expect(result).toMatchObject({ state: 'dangling', missing: ['shop/missing-gw'] });
  });

  it('does not claim coverage for a Gateway without a programmed address', () => {
    const unaddressed = {
      ...waypoint('shop-ingress', 'shop'),
      jsonData: {
        status: { addresses: [], conditions: [{ type: 'Programmed', status: 'False' }] },
      },
    };
    expect(
      resolveL7Coverage(
        policy({
          targetRefs: [
            { kind: 'Gateway', group: 'gateway.networking.k8s.io', name: 'shop-ingress' },
          ],
        }),
        {
          ...READY,
          gateways: [unaddressed],
          waypoints: [],
        }
      ).state
    ).toBe('unknown');
  });

  it('does not infer coverage from only one kind of mixed targetRefs', () => {
    const result = resolveL7Coverage(
      policy({
        targetRefs: [
          { kind: 'Gateway', group: 'gateway.networking.k8s.io', name: 'shop-ingress' },
          { kind: 'Service', name: 'reviews' },
        ],
      }),
      { ...READY, gateways: [waypoint('shop-ingress', 'shop', 'gw-uid')], waypoints: [] }
    );
    expect(result.state).toBe('unknown');
  });

  it('does not credit a cross-namespace Gateway targetRef', () => {
    const result = resolveL7Coverage(
      policy({
        targetRefs: [
          {
            kind: 'Gateway',
            group: 'gateway.networking.k8s.io',
            name: 'shared',
            namespace: 'other',
          },
        ],
      }),
      { ...READY, gateways: [waypoint('shared', 'other')], waypoints: [] }
    );
    expect(result.state).toBe('unknown');
  });

  it('does not call a supported but unread ServiceEntry target missing Service', () => {
    const result = resolveL7Coverage(
      policy({
        targetRefs: [{ group: 'networking.istio.io', kind: 'ServiceEntry', name: 'external' }],
      }),
      READY
    );
    expect(result.state).toBe('unknown');
  });

  it('does not credit sidecars for a Service targetRef without ambient mode', () => {
    expect(resolveL7Coverage(policy(), { ...READY, ambientEnabled: false }).state).toBe('unknown');
  });

  /* -------------------------------- sidecar -------------------------------- */

  it('leaves L7 to the sidecars when the mesh is not ambient', () => {
    expect(
      resolveL7Coverage(policy({ attachmentKind: 'selector', targetRefs: [] }), {
        ...READY,
        ambientEnabled: false,
        namespaces: SIDECAR_NS,
      }).state
    ).toBe('sidecar');
  });
});

describe('an unread ztunnel', () => {
  // The mesh may well be ambient with ztunnel denying this policy, so the one
  // answer that must not come out of here is "enforced by sidecars".
  const unreadable: L7Inputs = {
    ...READY,
    ambientEnabled: false,
    ambientUnknown: true,
    ambientUnknownReasons: ['DaemonSet access was denied in kube-system'],
  };

  it('is not reported as a sidecar mesh', () => {
    expect(resolveL7Coverage(policy(), unreadable).state).toBe('unknown');
  });

  it('names the namespace it could not read', () => {
    const result = resolveL7Coverage(policy(), unreadable);
    expect(result.state === 'unknown' && result.reason).toContain('kube-system');
  });

  // The Gateway's own proxy enforces it whether or not ztunnel runs, so the
  // reference is still checked rather than hidden behind "unconfirmed".
  it('still checks a Gateway target', () => {
    expect(
      resolveL7Coverage(
        policy({
          targetRefs: [{ kind: 'Gateway', group: 'gateway.networking.k8s.io', name: 'missing-gw' }],
        }),
        unreadable
      )
    ).toMatchObject({ state: 'dangling', targetKind: 'Gateway' });
    expect(
      resolveL7Coverage(
        policy({
          targetRefs: [
            { kind: 'Gateway', group: 'gateway.networking.k8s.io', name: 'shop-ingress' },
          ],
        }),
        {
          ...unreadable,
          gateways: [waypoint('shop-ingress', 'shop', 'gw-uid')],
          waypoints: [],
        }
      )
    ).toMatchObject({ state: 'covered', through: 'gateway' });
  });

  it('still classifies selector policies without L7 requirements as L4', () => {
    expect(
      resolveL7Coverage(
        policy({ l7Requirements: [], attachmentKind: 'selector', targetRefs: [] }),
        unreadable
      ).state
    ).toBe('l4');
  });

  it('reads a listed, absent ztunnel as a sidecar mesh', () => {
    const absent: L7Inputs = {
      ...READY,
      ambientEnabled: false,
      ambientUnknown: false,
      namespaces: SIDECAR_NS,
    };
    expect(
      resolveL7Coverage(policy({ attachmentKind: 'selector', targetRefs: [] }), absent).state
    ).toBe('sidecar');
  });
});

/**
 * A selector policy as istiod would hand it to ztunnel (#37). The action and
 * rules decide the outcome: ALLOW fails closed, DENY drops its L7 parts, and
 * AUDIT and CUSTOM never reach ztunnel.
 */
const selectorPolicy = (action: string, rules: AuthorizationRule[], ns = 'shop'): L7Subject => ({
  metadata: { namespace: ns },
  l7Requirements: l7Requirements(rules),
  targetRefs: [],
  attachmentKind: 'selector',
  selectorLabels: { app: 'reviews' },
  spec: { action, rules },
});

const paths = { to: [{ operation: { paths: ['/admin'] } }] };
const fromShop = { from: [{ source: { namespaces: ['shop'] } }] };

describe('what ztunnel makes of an action', () => {
  it('denies what an ALLOW policy with only L7 rules would allow', () => {
    expect(resolveL7Coverage(selectorPolicy('ALLOW', [paths]), READY)).toMatchObject({
      state: 'ztunnel-denies',
      allRules: true,
    });
  });

  it('says when only some ALLOW rules are lost', () => {
    expect(resolveL7Coverage(selectorPolicy('ALLOW', [fromShop, paths]), READY)).toMatchObject({
      state: 'ztunnel-denies',
      allRules: false,
    });
  });

  // The case that reads as "/admin is blocked" while nothing is.
  it('reports a DENY policy with only L7 attributes as blocking nothing', () => {
    expect(resolveL7Coverage(selectorPolicy('DENY', [paths]), READY)).toMatchObject({
      state: 'ztunnel-deny-gaps',
      effect: 'none',
      skipped: [0],
    });
  });

  it('reports a DENY entry mixing a port and a path as broader than written', () => {
    const mixed = { to: [{ operation: { ports: ['8080'], paths: ['/admin'] } }] };
    expect(resolveL7Coverage(selectorPolicy('DENY', [mixed]), READY)).toMatchObject({
      state: 'ztunnel-deny-gaps',
      effect: 'broader',
      broader: [0],
    });
  });

  // istiod ANDs a rule's clauses, and a clause left empty matches nothing, so
  // an L4 `from` does not rescue an L7-only `to`.
  it('voids a DENY rule whose to clause is L7 only, even with an L4 from clause', () => {
    expect(
      resolveL7Coverage(selectorPolicy('DENY', [{ ...fromShop, ...paths }]), READY)
    ).toMatchObject({ state: 'ztunnel-deny-gaps', effect: 'none' });
  });

  it('voids a DENY rule with an L7 condition', () => {
    const rule = { ...fromShop, when: [{ key: 'request.headers[x-admin]', values: ['1'] }] };
    expect(resolveL7Coverage(selectorPolicy('DENY', [rule]), READY)).toMatchObject({
      state: 'ztunnel-deny-gaps',
      effect: 'none',
    });
  });

  it('keeps the L4 rules of a DENY policy and skips the L7 ones', () => {
    expect(resolveL7Coverage(selectorPolicy('DENY', [fromShop, paths]), READY)).toMatchObject({
      state: 'ztunnel-deny-gaps',
      effect: 'partial',
      broader: [],
      skipped: [1],
    });
  });

  it.each(['AUDIT', 'CUSTOM'])('reports %s as not enforced by ztunnel, L7 or not', action => {
    expect(resolveL7Coverage(selectorPolicy(action, [fromShop]), READY)).toMatchObject({
      state: 'ztunnel-unsupported',
      action,
    });
    expect(resolveL7Coverage(selectorPolicy(action, [paths]), READY).state).toBe(
      'ztunnel-unsupported'
    );
  });
});

describe('which data plane enforces a selector policy', () => {
  // The normal state of a cluster moving from sidecars to ambient.
  it('leaves a sidecar namespace to its sidecars even when ztunnel runs', () => {
    expect(
      resolveL7Coverage(selectorPolicy('DENY', [paths]), { ...READY, namespaces: SIDECAR_NS }).state
    ).toBe('sidecar');
    expect(
      resolveL7Coverage(selectorPolicy('CUSTOM', [paths]), { ...READY, namespaces: SIDECAR_NS })
        .state
    ).toBe('sidecar');
  });

  it('treats a namespace with both labels as sidecar while injection applies', () => {
    const both = [
      namespace('shop', { 'istio.io/dataplane-mode': 'ambient', 'istio-injection': 'enabled' }),
    ];
    // Its pods without a sidecar are in ambient, where ztunnel applies the policy.
    expect(
      resolveL7Coverage(selectorPolicy('ALLOW', [paths]), { ...READY, namespaces: both })
    ).toMatchObject({ state: 'sidecar', ambientPods: true });
    expect(
      resolveL7Coverage(selectorPolicy('ALLOW', [paths]), { ...READY, namespaces: SIDECAR_NS })
    ).not.toHaveProperty('ambientPods');
  });

  it('names the namespace label the ztunnel verdict rests on', () => {
    const result = resolveL7Coverage(selectorPolicy('DENY', [paths]), READY);
    expect(result.state === 'ztunnel-deny-gaps' && result.reason).toContain(
      'namespace shop is labelled for ambient mode'
    );
  });

  it('does not need ztunnel to be readable for a sidecar namespace', () => {
    expect(
      resolveL7Coverage(selectorPolicy('ALLOW', [paths]), {
        ...READY,
        ambientEnabled: false,
        ambientUnknown: true,
        namespaces: SIDECAR_NS,
      }).state
    ).toBe('sidecar');
  });

  it('cannot judge an ambient namespace when no ztunnel was found', () => {
    const result = resolveL7Coverage(selectorPolicy('ALLOW', [paths]), {
      ...READY,
      ambientEnabled: false,
    });
    expect(result.state).toBe('unknown');
    expect(result.state === 'unknown' && result.reason).toContain('no ztunnel was found');
  });

  it('cannot judge a namespace that is not in the mesh', () => {
    const result = resolveL7Coverage(selectorPolicy('ALLOW', [paths]), {
      ...READY,
      namespaces: [namespace('shop')],
    });
    expect(result.state).toBe('unknown');
    expect(result.state === 'unknown' && result.reason).toContain('not in the mesh');
  });

  it('cannot judge a namespace it could not read', () => {
    expect(
      resolveL7Coverage(selectorPolicy('ALLOW', [paths]), { ...READY, namespaces: null }).state
    ).toBe('unknown');
  });

  it('reads a mesh-wide policy as the sidecars’ when no ztunnel runs', () => {
    expect(
      resolveL7Coverage(selectorPolicy('ALLOW', [paths], 'istio-system'), {
        ...READY,
        ambientEnabled: false,
        pods: [selectedPod('reviews', 'shop', { app: 'reviews' }, [{ name: 'istio-proxy' }])],
      }).state
    ).toBe('selected');
  });
});

describe('selector policy edge cases', () => {
  const meshWide = (action: string, rules: AuthorizationRule[]) =>
    selectorPolicy(action, rules, 'istio-system');

  it('cannot judge a mesh-wide policy while ztunnel cannot be read', () => {
    const result = resolveL7Coverage(meshWide('DENY', [paths]), {
      ...READY,
      ambientEnabled: false,
      ambientUnknown: true,
      ambientUnknownReasons: ['DaemonSet access was denied in kube-system'],
    });
    expect(result.state).toBe('unknown');
    expect(result.state === 'unknown' && result.reason).toContain('kube-system');
  });

  it('marks a mesh-wide verdict as applying to ambient workloads', () => {
    expect(resolveL7Coverage(meshWide('DENY', [paths]), READY)).toMatchObject({
      state: 'ztunnel-deny-gaps',
      effect: 'none',
      scope: 'mesh',
    });
    expect(resolveL7Coverage(meshWide('AUDIT', [fromShop]), READY)).toMatchObject({
      state: 'ztunnel-unsupported',
      scope: 'mesh',
    });
  });

  it('does not name the namespace label for a mesh-wide policy', () => {
    const result = resolveL7Coverage(meshWide('ALLOW', [paths]), READY);
    expect(result.state === 'ztunnel-denies' && result.reason).not.toContain('labelled');
  });

  it('recognizes a root selector that only matches an ingress Envoy', () => {
    const result = resolveL7Coverage(
      { ...meshWide('DENY', [paths]), selectorLabels: { istio: 'ingressgateway' } },
      {
        ...READY,
        namespaces: [namespace('istio-system')],
        pods: [
          selectedPod(
            'ingress',
            'istio-system',
            {
              istio: 'ingressgateway',
              'gateway.istio.io/managed': 'istio.io-gateway-controller',
            },
            [{ name: 'istio-proxy' }]
          ),
        ],
      }
    );
    expect(result).toMatchObject({ state: 'selected', envoyPods: 1, ambientPods: 0 });
  });

  it('keeps both Envoy and ambient effects for a root selector spanning data planes', () => {
    const result = resolveL7Coverage(meshWide('ALLOW', [paths]), {
      ...READY,
      pods: [
        selectedPod('sidecar', 'shop', { app: 'reviews' }, [{ name: 'istio-proxy' }]),
        selectedPod('ambient', 'shop'),
      ],
    });
    expect(result).toMatchObject({
      state: 'selected',
      envoyPods: 1,
      ambientPods: 1,
      ambientCoverage: { state: 'ztunnel-denies' },
    });
  });

  // A waypoint enforces targetRef policies only, and ztunnel's container is
  // also named istio-proxy: neither is an Envoy that takes a selector policy.
  it('does not count waypoint or ztunnel Pods as Envoy', () => {
    const result = resolveL7Coverage(
      { ...meshWide('DENY', [paths]), selectorLabels: { tier: 'proxy' } },
      {
        ...READY,
        namespaces: [namespace('istio-system'), namespace('shop')],
        pods: [
          selectedPod(
            'shop-waypoint',
            'shop',
            {
              tier: 'proxy',
              'gateway.istio.io/managed': 'istio.io-mesh-controller',
              'gateway.networking.k8s.io/gateway-class-name': 'istio-waypoint',
            },
            [{ name: 'istio-proxy' }]
          ),
          selectedPod(
            'ztunnel',
            'istio-system',
            { tier: 'proxy', app: 'ztunnel', 'app.kubernetes.io/part-of': 'istio' },
            [{ name: 'istio-proxy' }]
          ),
          selectedPod(
            'istiod',
            'istio-system',
            { tier: 'proxy', app: 'istiod', 'app.kubernetes.io/part-of': 'istio' },
            [{ name: 'discovery' }]
          ),
        ],
      }
    );
    expect(result).toMatchObject({
      state: 'selected',
      envoyPods: 0,
      ambientPods: 0,
      skippedPods: 3,
    });
    expect(enforcementLabel(result).label).toBe('L7 — no matching pod enforces it');
  });

  it('says nothing enforces a root selector whose Pods are all outside the mesh', () => {
    const result = resolveL7Coverage(meshWide('DENY', [paths]), {
      ...READY,
      namespaces: [namespace('batch')],
      pods: [selectedPod('job', 'batch', { app: 'reviews' }, [], false)],
    });
    expect(result).toMatchObject({
      state: 'selected',
      envoyPods: 0,
      ambientPods: 0,
      outsidePods: 1,
    });
  });

  // With no Envoy among them, the verdict is ztunnel's, not a mix.
  it('reports ztunnel when only ambient Pods enforce, beside Pods outside the mesh', () => {
    const result = resolveL7Coverage(meshWide('DENY', [paths]), {
      ...READY,
      namespaces: [...READY.namespaces!, namespace('batch')],
      pods: [
        selectedPod('reviews', 'shop'),
        selectedPod('job', 'batch', { app: 'reviews' }, [], false),
      ],
    });
    expect(result).toMatchObject({
      state: 'selected',
      envoyPods: 0,
      ambientPods: 1,
      outsidePods: 1,
    });
    const ztunnel = result.state === 'selected' ? result.ambientCoverage : undefined;
    expect(ztunnel).toBeDefined();
    expect(enforcementLabel(result)).toEqual(enforcementLabel(ztunnel!));
    expect(enforcementLabel(result).label).not.toContain('mixed');
  });

  // The namespace label is the intent; Istio marks the Pods it enrolled, and
  // the traffic of the others bypasses ztunnel.
  it('does not count an ambient-labelled Pod Istio has not enrolled', () => {
    const result = resolveL7Coverage(meshWide('DENY', [paths]), {
      ...READY,
      pods: [selectedPod('reviews', 'shop', { app: 'reviews' }, [], false)],
    });
    expect(result.state).toBe('unknown');
    expect(result.state === 'unknown' && result.reason).toContain('not marked enrolled');
  });

  it('does not infer a root selector from a partial Pod list', () => {
    expect(
      resolveL7Coverage(meshWide('DENY', [paths]), { ...READY, podsComplete: false }).state
    ).toBe('unknown');
  });

  it('does not infer mesh-wide selector scope from an unconfirmed root without ambient', () => {
    expect(
      resolveL7Coverage(meshWide('DENY', [paths]), {
        ...READY,
        ambientEnabled: false,
        rootVerified: false,
      }).state
    ).toBe('unknown');
  });

  it('cannot judge an ambient namespace while ztunnel cannot be read', () => {
    const result = resolveL7Coverage(selectorPolicy('ALLOW', [paths]), {
      ...READY,
      ambientUnknown: true,
    });
    expect(result).toMatchObject({
      state: 'unknown',
      reason: 'ambient mode could not be confirmed',
    });
  });

  it('cannot judge a policy whose namespace is missing from the list', () => {
    const result = resolveL7Coverage(selectorPolicy('ALLOW', [paths], 'elsewhere'), READY);
    expect(result.state).toBe('unknown');
    expect(result.state === 'unknown' && result.reason).toContain('could not be read');
  });

  it('waits while the mesh state is loading', () => {
    expect(
      resolveL7Coverage(selectorPolicy('DENY', [paths]), { ...READY, loading: true })
    ).toMatchObject({
      state: 'unknown',
      reason: 'still reading the mesh state',
    });
  });

  it('names a namespace-wide policy by its attachment', () => {
    const result = resolveL7Coverage(
      { ...selectorPolicy('DENY', [paths]), attachmentKind: 'namespace' },
      READY
    );
    expect(result.state === 'ztunnel-deny-gaps' && result.reason).toContain(
      'neither selector nor targetRef'
    );
  });

  // One rule blocks more than written while another blocks nothing.
  it('reports a DENY with both broader and skipped rules as mixed', () => {
    const mixed = { to: [{ operation: { ports: ['8080'], paths: ['/admin'] } }] };
    expect(resolveL7Coverage(selectorPolicy('DENY', [mixed, paths]), READY)).toMatchObject({
      effect: 'mixed',
      broader: [0],
      skipped: [1],
    });
  });

  // A policy in the root namespace reaches every namespace, its selector
  // included, so an unconfirmed root leaves the scope unknown.
  it('does not judge a selector policy while the root namespace is unconfirmed', () => {
    const result = resolveL7Coverage(selectorPolicy('DENY', [paths]), {
      ...READY,
      rootVerified: false,
    });
    expect(result.state).toBe('unknown');
    expect(result.state === 'unknown' && result.reason).toContain(
      'root namespace is not confirmed'
    );
  });

  // A rule with no L7 attribute can still match nothing at ztunnel, for example
  // an L4 condition with no values; what counts is whether any rule can match.
  it('says an ALLOW policy matches nothing when no rule can match at ztunnel', () => {
    const empty = { when: [{ key: 'source.ip' }] };
    expect(resolveL7Coverage(selectorPolicy('ALLOW', [empty, paths]), READY)).toMatchObject({
      state: 'ztunnel-denies',
      allRules: true,
    });
  });
});

describe('selector policy with the injector webhooks', () => {
  const both = [
    namespace('shop', { 'istio.io/dataplane-mode': 'ambient', 'istio.io/rev': 'default' }),
  ];

  it('treats a namespace no injector selects by its ambient label', () => {
    expect(
      resolveL7Coverage(selectorPolicy('DENY', [paths]), {
        ...READY,
        namespaces: both,
        injectors: withoutDefaultTag,
      })
    ).toMatchObject({ state: 'ztunnel-deny-gaps', effect: 'none' });
  });

  it('keeps sidecar while an injector selects it', () => {
    expect(
      resolveL7Coverage(selectorPolicy('DENY', [paths]), {
        ...READY,
        namespaces: both,
        injectors: withDefaultTag,
      })
    ).toMatchObject({ state: 'sidecar', ambientPods: true });
  });

  it('says so when the injectors could not be read', () => {
    expect(
      resolveL7Coverage(selectorPolicy('DENY', [paths]), {
        ...READY,
        namespaces: SIDECAR_NS,
        injectors: unreadable,
      })
    ).toMatchObject({ state: 'sidecar', injectorUnverified: true });
  });
});

// A targetRef puts a policy on a waypoint or gateway, a full Envoy that takes
// every action, so the action does not change that verdict.
describe('a targetRef policy keeps its waypoint verdict whatever the action', () => {
  it.each(['DENY', 'AUDIT', 'CUSTOM'])('%s', action => {
    expect(
      resolveL7Coverage({ ...policy(), spec: { action, rules: [paths] } }, READY)
    ).toMatchObject({ state: 'covered', through: 'waypoint' });
  });
});

/**
 * Each row was measured on kind with Istio 1.30.1: the policy selected a pod
 * in an ambient namespace with no waypoint, serving on ports 8080 and 9090,
 * and a client in the same namespace called it on both ports at / and
 * /admin. `measured` is what the traffic did; the verdict has to say the
 * same, because this is what the page tells people about their security
 * policy (#37).
 */
describe('verdicts match traffic measured on a real ambient mesh', () => {
  const op = (o: Record<string, string[]>) => ({ operation: o });
  const fromNs = { from: [{ source: { namespaces: ['shop'] } }] };
  const L7_ONLY = 'nothing blocked';
  it.each<{
    label: string;
    action: string;
    rules: AuthorizationRule[];
    measured: string;
    verdict: Record<string, unknown>;
  }>([
    {
      label: 'DENY, paths only',
      action: 'DENY',
      rules: [{ to: [op({ paths: ['/admin'] })] }],
      measured: L7_ONLY,
      verdict: { state: 'ztunnel-deny-gaps', effect: 'none' },
    },
    {
      label: 'DENY, notPaths only',
      action: 'DENY',
      rules: [{ to: [op({ notPaths: ['/healthz'] })] }],
      measured: L7_ONLY,
      verdict: { state: 'ztunnel-deny-gaps', effect: 'none' },
    },
    {
      label: 'DENY, a port and a path in one entry',
      action: 'DENY',
      rules: [{ to: [op({ ports: ['8080'], paths: ['/admin'] })] }],
      measured: 'all of 8080 blocked, / included',
      verdict: { state: 'ztunnel-deny-gaps', effect: 'broader', broader: [0], dropped: [] },
    },
    {
      label: 'DENY, a path entry or a port entry',
      action: 'DENY',
      rules: [{ to: [op({ paths: ['/admin'] }), op({ ports: ['8080'] })] }],
      measured: '8080 blocked, /admin on 9090 passes',
      verdict: { state: 'ztunnel-deny-gaps', effect: 'partial', broader: [], dropped: [0] },
    },
    {
      label: 'DENY, a port-and-path entry or a path entry',
      action: 'DENY',
      rules: [{ to: [op({ ports: ['8080'], paths: ['/admin'] }), op({ paths: ['/x'] })] }],
      measured: 'all of 8080 blocked, 9090 passes',
      verdict: { state: 'ztunnel-deny-gaps', effect: 'mixed', broader: [0], dropped: [0] },
    },
    {
      label: 'DENY, L4 from and L7 to in one rule',
      action: 'DENY',
      rules: [{ ...fromNs, to: [op({ paths: ['/admin'] })] }],
      measured: L7_ONLY,
      verdict: { state: 'ztunnel-deny-gaps', effect: 'none' },
    },
    {
      label: 'DENY, L4 to and an L7 condition in one rule',
      action: 'DENY',
      rules: [
        { to: [op({ ports: ['8080'] })], when: [{ key: 'request.headers[x-a]', values: ['1'] }] },
      ],
      measured: L7_ONLY,
      verdict: { state: 'ztunnel-deny-gaps', effect: 'none' },
    },
    {
      label: 'DENY, remoteIpBlocks only',
      action: 'DENY',
      rules: [{ from: [{ source: { remoteIpBlocks: ['0.0.0.0/0'] } }] }],
      measured: L7_ONLY,
      verdict: { state: 'ztunnel-deny-gaps', effect: 'none' },
    },
    {
      label: 'DENY, namespaces only (L4 control)',
      action: 'DENY',
      rules: [fromNs],
      measured: 'everything blocked',
      verdict: { state: 'l4' },
    },
    {
      label: 'ALLOW, paths only',
      action: 'ALLOW',
      rules: [{ to: [op({ paths: ['/admin'] })] }],
      measured: 'everything blocked',
      verdict: { state: 'ztunnel-denies', allRules: true },
    },
    {
      label: 'ALLOW, requestPrincipals only',
      action: 'ALLOW',
      rules: [{ from: [{ source: { requestPrincipals: ['*'] } }] }],
      measured: 'everything blocked',
      verdict: { state: 'ztunnel-denies', allRules: true },
    },
    {
      label: 'ALLOW, a namespace rule and a path rule',
      action: 'ALLOW',
      rules: [fromNs, { to: [op({ paths: ['/admin'] })] }],
      measured: 'the namespace rule still allows',
      verdict: { state: 'ztunnel-denies', allRules: false },
    },
    {
      label: 'AUDIT',
      action: 'AUDIT',
      rules: [fromNs],
      measured: 'no effect',
      verdict: { state: 'ztunnel-unsupported', action: 'AUDIT' },
    },
  ])('$label: $measured', ({ action, rules, verdict }) => {
    expect(resolveL7Coverage(selectorPolicy(action, rules), READY)).toMatchObject(verdict);
  });

  it('mesh-wide DENY, paths only: nothing blocked', () => {
    expect(
      resolveL7Coverage(
        selectorPolicy('DENY', [{ to: [op({ paths: ['/admin'] })] }], 'istio-system'),
        READY
      )
    ).toMatchObject({ state: 'ztunnel-deny-gaps', effect: 'none', scope: 'mesh' });
  });
});

// A dry-run policy only records what it would decide, wherever it attaches.
describe('a dry-run policy', () => {
  const dryRun = { 'istio.io/dry-run': 'true' };

  it.each<[string, L7Subject]>([
    [
      'a selector DENY with L7 rules',
      { ...selectorPolicy('DENY', [paths]), metadata: { namespace: 'shop', annotations: dryRun } },
    ],
    [
      'an L4 policy',
      {
        ...selectorPolicy('DENY', [fromShop]),
        metadata: { namespace: 'shop', annotations: dryRun },
      },
    ],
    ['a targetRef policy', policy({ metadata: { namespace: 'shop', annotations: dryRun } })],
  ])('is reported as dry run, not enforced: %s', (_label, subject) => {
    expect(resolveL7Coverage(subject, READY).state).toBe('dry-run');
  });

  it('is judged as usual when the annotation is false', () => {
    const subject = {
      ...selectorPolicy('DENY', [paths]),
      metadata: { namespace: 'shop', annotations: { 'istio.io/dry-run': 'false' } },
    };
    expect(resolveL7Coverage(subject, READY).state).toBe('ztunnel-deny-gaps');
  });

  // istiod parses the value with Go's strconv.ParseBool.
  it.each([
    ['true', true],
    ['True', true],
    ['TRUE', true],
    ['1', true],
    ['t', true],
    ['T', true],
    ['false', false],
    ['0', false],
    ['yes', false],
    ['', false],
    [undefined, false],
  ])('reads %j as dry run: %s', (value, expected) => {
    expect(isDryRun(value)).toBe(expected);
  });
});

describe('review follow-ups', () => {
  const both = [
    namespace('shop', { 'istio.io/dataplane-mode': 'ambient', 'istio-injection': 'enabled' }),
  ];

  // With no ztunnel, every workload enforces it in its sidecar, root or not.
  it('does not need the root namespace when the mesh has no ambient', () => {
    expect(
      resolveL7Coverage(selectorPolicy('DENY', [paths]), {
        ...READY,
        ambientEnabled: false,
        rootVerified: false,
        namespaces: SIDECAR_NS,
      }).state
    ).toBe('sidecar');
  });

  it('names a failed istiod lookup as why the root is unconfirmed', () => {
    const unconfirmed = { ...READY, ambientUnknown: true, rootVerified: false };
    const result = resolveL7Coverage(selectorPolicy('DENY', [paths]), {
      ...unconfirmed,
      istiodWhere: 'not-found',
    });
    expect(result.state === 'unknown' && result.reason).toContain(
      'the namespace istiod runs in could not be found'
    );
    const other = resolveL7Coverage(selectorPolicy('DENY', [paths]), unconfirmed);
    expect(other.state === 'unknown' && other.reason).toContain('mesh config not readable');
  });

  it('still needs the root namespace while ambient mode is unconfirmed', () => {
    expect(
      resolveL7Coverage(selectorPolicy('DENY', [paths]), {
        ...READY,
        ambientEnabled: false,
        ambientUnknown: true,
        rootVerified: false,
        namespaces: SIDECAR_NS,
      }).state
    ).toBe('unknown');
  });

  // Pods without a sidecar are only in ambient if ztunnel runs.
  it('does not claim ambient pods when no ztunnel runs', () => {
    expect(
      resolveL7Coverage(selectorPolicy('DENY', [paths]), {
        ...READY,
        ambientEnabled: false,
        namespaces: both,
      })
    ).not.toHaveProperty('ambientPods');
  });

  it('passes the action on so the note can say what happens to those pods', () => {
    expect(
      resolveL7Coverage(selectorPolicy('CUSTOM', [fromShop]), { ...READY, namespaces: both })
    ).toMatchObject({ state: 'sidecar', ambientPods: true, action: 'CUSTOM', requirements: [] });
  });
});

// Rules are OR'd within a policy, and ALLOW policies with each other, so a
// verdict on one rule is not a verdict on the traffic.
describe('verdicts that depend on how rules combine', () => {
  const both = [
    namespace('shop', { 'istio.io/dataplane-mode': 'ambient', 'istio-injection': 'enabled' }),
  ];

  // `{}` matches every request before and after ztunnel drops the path rule.
  it('says a DENY with a match-all rule blocks everything, not that parts get through', () => {
    expect(resolveL7Coverage(selectorPolicy('DENY', [{}, paths]), READY)).toMatchObject({
      state: 'ztunnel-deny-gaps',
      effect: 'all',
      matchAll: [0],
      skipped: [1],
    });
  });

  it('finds the match-all rule wherever it sits', () => {
    const mixed = { to: [{ operation: { ports: ['8080'], paths: ['/admin'] } }] };
    expect(resolveL7Coverage(selectorPolicy('DENY', [mixed, paths, {}]), READY)).toMatchObject({
      effect: 'all',
      matchAll: [2],
    });
  });

  // A port-only entry for the same port already blocks all of it, so the
  // mixed entry blocks nothing more; the verdict names the rule, and the
  // label says "may" rather than claim more traffic is blocked.
  it('still reports a broadened rule beside one that covers it, as a rule change', () => {
    const portOnly = { to: [{ operation: { ports: ['8080'] } }] };
    const mixed = { to: [{ operation: { ports: ['8080'], paths: ['/admin'] } }] };
    expect(resolveL7Coverage(selectorPolicy('DENY', [portOnly, mixed]), READY)).toMatchObject({
      effect: 'broader',
      broader: [1],
    });
  });

  it('keeps a DENY with no rule left to match as blocking nothing', () => {
    expect(resolveL7Coverage(selectorPolicy('DENY', [paths]), READY)).toMatchObject({
      effect: 'none',
    });
    expect(resolveL7Coverage(selectorPolicy('DENY', [paths]), READY)).not.toHaveProperty(
      'matchAll'
    );
  });

  // ztunnel could not be read: the pods without a sidecar may still be in
  // ambient, which the verdict used to drop in favour of "enforced by sidecars".
  it('keeps ambient pods open in a dual-labelled namespace when ztunnel is unread', () => {
    expect(
      resolveL7Coverage(selectorPolicy('DENY', [paths]), {
        ...READY,
        ambientEnabled: false,
        ambientUnknown: true,
        namespaces: both,
      })
    ).toMatchObject({ state: 'sidecar', ambientPods: true, ambientUnconfirmed: true });
  });

  it('does not mark ambient pods unconfirmed once ztunnel is found', () => {
    expect(
      resolveL7Coverage(selectorPolicy('DENY', [paths]), { ...READY, namespaces: both })
    ).not.toHaveProperty('ambientUnconfirmed');
  });
});

// With several clusters selected, the same namespace name can be ambient in
// one and sidecar in another; the policy's own cluster decides.
describe('a namespace name shared across clusters', () => {
  const inCluster = (cluster: string, labels: Record<string, string>) => ({
    ...namespace('shop', labels),
    cluster,
  });
  const namespaces = [
    inCluster('b', { 'istio-injection': 'enabled' }),
    inCluster('a', { 'istio.io/dataplane-mode': 'ambient' }),
  ];

  it("reads the policy's own cluster even when another cluster's namespace comes first", () => {
    expect(
      resolveL7Coverage(
        { ...selectorPolicy('DENY', [paths]), cluster: 'a' },
        { ...READY, namespaces }
      )
    ).toMatchObject({ state: 'ztunnel-deny-gaps', effect: 'none' });
  });

  it('reads the sidecar namespace for a policy in that cluster', () => {
    expect(
      resolveL7Coverage(
        { ...selectorPolicy('DENY', [paths]), cluster: 'b' },
        { ...READY, namespaces }
      ).state
    ).toBe('sidecar');
  });

  // A single cluster sets no cluster on either side; the name alone decides.
  it('matches by name when the objects carry no cluster', () => {
    expect(
      resolveL7Coverage(selectorPolicy('DENY', [paths]), {
        ...READY,
        namespaces: [namespace('shop', { 'istio.io/dataplane-mode': 'ambient' })],
      })
    ).toMatchObject({ effect: 'none' });
  });
});

// The root namespace's policies reach every namespace. Without ztunnel the
// sidecars across the mesh enforce them, whatever the root itself is labelled.
describe('a root-namespace policy in a sidecar-only mesh', () => {
  it('is enforced by sidecars mesh-wide, not by the root namespace labels', () => {
    expect(
      resolveL7Coverage(selectorPolicy('DENY', [paths], 'istio-system'), {
        ...READY,
        ambientEnabled: false,
        rootVerified: true,
        namespaces: [namespace('istio-system')],
        pods: [
          selectedPod('ingress', 'istio-system', { app: 'reviews' }, [{ name: 'istio-proxy' }]),
        ],
      })
    ).toEqual({
      state: 'selected',
      requirements: ['rules[0].to[0].operation.paths'],
      envoyPods: 1,
      ambientPods: 0,
      outsidePods: 0,
      skippedPods: 0,
    });
  });

  it('keeps a namespace policy scoped to its namespace', () => {
    expect(
      resolveL7Coverage(selectorPolicy('DENY', [paths]), {
        ...READY,
        ambientEnabled: false,
        rootVerified: true,
        namespaces: SIDECAR_NS,
      })
    ).not.toHaveProperty('scope');
  });
});

describe('source.trustDomain at ztunnel, by istiod version', () => {
  // From istiod 1.30.2 to 1.30.8 the only rule of this ALLOW policy is HTTP for
  // ztunnel, so it fails closed there; from 1.30.9, 1.31.5 and 1.32.1 it is L4.
  const trustDomain = { when: [{ key: 'source.trustDomain', values: ['example.com'] }] };
  const td = selectorPolicy('ALLOW', [trustDomain]);

  it('counts it as L4 with a patched istiod', () => {
    expect(resolveL7Coverage(td, { ...READY, trustDomainSupport: 'patched' })).toEqual({
      state: 'l4',
      requirements: [],
    });
  });

  it('keeps the fail-closed verdict with an unpatched istiod', () => {
    expect(resolveL7Coverage(td, { ...READY, trustDomainSupport: 'unpatched' })).toMatchObject({
      state: 'ztunnel-denies',
      requirements: ['rules[0].when[0].key = source.trustDomain'],
      allRules: true,
    });
  });

  it('says the verdict is unconfirmed when the istiod version is unknown', () => {
    for (const inputs of [READY, { ...READY, trustDomainSupport: 'unknown' as const }]) {
      expect(resolveL7Coverage(td, inputs)).toMatchObject({
        state: 'unknown',
        reason: expect.stringContaining('istiod version could not be read'),
      });
    }
  });

  it('drops it from the L7 requirements when no proxy reads it', () => {
    // Before 1.30.2 a waypoint drops the rule too, so it is no reason for one;
    // the trust domain warning on the page says what happens instead.
    expect(resolveL7Coverage(td, { ...READY, trustDomainSupport: 'ignored' })).toEqual({
      state: 'l4',
      requirements: [],
    });
    const withPath = selectorPolicy('ALLOW', [
      { ...trustDomain, to: [{ operation: { paths: ['/admin'] } }] },
    ]);
    expect(resolveL7Coverage(withPath, { ...READY, trustDomainSupport: 'ignored' })).toMatchObject({
      state: 'ztunnel-denies',
      requirements: ['rules[0].to[0].operation.paths'],
    });
  });

  it('still credits sidecars with the rest of the policy whatever the version', () => {
    expect(
      resolveL7Coverage(td, { ...READY, namespaces: SIDECAR_NS, trustDomainSupport: 'unknown' })
        .state
    ).toBe('sidecar');
  });

  it('leaves a dry-run policy to its own notice', () => {
    const dryRun = {
      ...td,
      metadata: { ...td.metadata, annotations: { 'istio.io/dry-run': 'true' } },
    };
    expect(resolveL7Coverage(dryRun, { ...READY, trustDomainSupport: 'unknown' }).state).toBe(
      'dry-run'
    );
  });
});

// pilot/pkg/serviceregistry/ambient/waypoints.go: makeAllowedRoutes and
// makeWaypointSelector, as istiod reads them.
describe('waypointAdmits', () => {
  const withListener = (
    listener: Record<string, unknown>,
    annotations?: Record<string, string>
  ) => ({
    metadata: { namespace: 'infra', ...(annotations ? { annotations } : {}) },
    jsonData: { spec: { listeners: [listener] } },
  });

  it('reads only the listener with protocol HBONE and port 15008', () => {
    const all = { allowedRoutes: { namespaces: { from: 'All' } } };
    expect(
      waypointAdmits(withListener({ protocol: 'HBONE', port: 15008, ...all }), 'shop', {}, {})
    ).toBe(true);
    // Another port: no HBONE listener, so Same.
    expect(
      waypointAdmits(withListener({ protocol: 'HBONE', port: 15009, ...all }), 'shop', {}, {})
    ).toBe(false);
  });

  it('admits nothing for a Selector with no selector', () => {
    const listener = {
      protocol: 'HBONE',
      port: 15008,
      allowedRoutes: { namespaces: { from: 'Selector' } },
    };
    expect(waypointAdmits(withListener(listener), 'shop', {}, {})).toBe(false);
  });

  // getGatewayOrGatewayClassAnnotation: the Gateway's, else its class's.
  // makeInboundBinding and findBoundListener: a port binding picks that
  // listener, on the Gateway or else its class; without it, the HBONE one.
  it('follows the listener an inbound binding names', () => {
    const hbone = {
      protocol: 'HBONE',
      port: 15008,
      allowedRoutes: { namespaces: { from: 'All' } },
    };
    const bound = { protocol: 'HTTP', port: 15088 };
    const gw = (annotations?: Record<string, string>) => ({
      metadata: { namespace: 'infra', ...(annotations ? { annotations } : {}) },
      jsonData: { spec: { listeners: [hbone, bound] } },
    });
    const binding = { 'ambient.istio.io/waypoint-inbound-binding': 'PROXY/15088' };
    expect(waypointAdmits(gw(binding), 'shop', {}, {})).toBe(false);
    expect(waypointAdmits(gw(), 'shop', {}, { annotations: binding })).toBe(false);
    expect(waypointAdmits(gw(), 'shop', {}, {})).toBe(true);
    // A value istiod rejects is no binding.
    expect(
      waypointAdmits(gw({ 'ambient.istio.io/waypoint-inbound-binding': 'TCP' }), 'shop', {}, {})
    ).toBe(true);
  });

  // Unread, the class may bind any listener: the answer holds where all agree.
  it('decides without the class where every listener agrees', () => {
    const listener = { protocol: 'HBONE', port: 15008 };
    expect(waypointAdmits(withListener(listener), 'infra', {}, null)).toBe(true);
    expect(waypointAdmits(withListener(listener), 'shop', {}, null)).toBe(false);
    const mixed = {
      metadata: { namespace: 'infra' },
      jsonData: {
        spec: {
          listeners: [
            { protocol: 'HBONE', port: 15008, allowedRoutes: { namespaces: { from: 'All' } } },
            { protocol: 'HTTP', port: 15088 },
          ],
        },
      },
    };
    expect(waypointAdmits(mixed, 'shop', {}, null)).toBeUndefined();
  });
});

describe('istiodTrustDomainSupport', () => {
  const running = [
    {
      jsonData: {
        spec: {
          replicas: 1,
          template: { spec: { containers: [{ image: 'docker.io/istio/pilot:1.30.9' }] } },
        },
      },
    },
  ];

  // The istiods in view may not be the ones serving the mesh.
  it('is unknown unless the namespace istiod runs in is known', () => {
    const known = { istiod: running, controlPlaneUnknown: false, istiodWhere: 'known' as const };
    expect(istiodTrustDomainSupport(known)).not.toBe('unknown');
    expect(istiodTrustDomainSupport({ ...known, istiodWhere: 'istio-system-hidden' })).toBe(
      'unknown'
    );
    expect(istiodTrustDomainSupport({ ...known, controlPlaneUnknown: true })).toBe('unknown');
  });
});

describe('waypointClassOf', () => {
  const wp = { jsonData: { spec: { gatewayClassName: 'istio-waypoint' } } };

  it("reads the waypoint's class, none where the class is missing, and not where unread", () => {
    const annotations = { 'ambient.istio.io/waypoint-inbound-binding': 'PROXY' };
    expect(
      waypointClassOf(wp, [{ metadata: { name: 'istio-waypoint', annotations } }])
    ).toMatchObject({ annotations });
    expect(waypointClassOf(wp, [])).toEqual({});
    expect(waypointClassOf(wp, null)).toBeNull();
  });
});

// gatewayToWaypointTransform: the class's label, which the Gateway's overrides.
describe('waypointHandles', () => {
  const forWorkload = { labels: { 'istio.io/waypoint-for': 'workload' } };

  it("takes the Gateway's label, else its class's, else service", () => {
    expect(waypointHandles({ metadata: {} }, forWorkload)).toBe('workload');
    expect(
      waypointHandles({ metadata: { labels: { 'istio.io/waypoint-for': 'all' } } }, forWorkload)
    ).toBe('all');
    expect(waypointHandles({ metadata: {} }, {})).toBe('service');
    expect(waypointHandles({ metadata: {} }, null)).toBeUndefined();
  });
});

describe('a waypoint whose GatewayClass decides', () => {
  const services = [
    service('reviews', 'shop', {
      'istio.io/use-waypoint': 'wp',
      'istio.io/use-waypoint-namespace': 'infra',
    }),
  ];
  const withListeners = (listeners: Record<string, unknown>[]) => ({
    ...waypoint('wp', 'infra'),
    jsonData: {
      ...waypoint('wp', 'infra').jsonData,
      spec: { gatewayClassName: 'istio-waypoint', listeners },
    },
  });
  const all = { protocol: 'HBONE', port: 15008, allowedRoutes: { namespaces: { from: 'All' } } };

  it('is not enforced where the class takes workload traffic only', () => {
    const inputs = {
      ...READY,
      waypoints: [withListeners([all])],
      services,
      gatewayClasses: [
        { metadata: { name: 'istio-waypoint', labels: { 'istio.io/waypoint-for': 'workload' } } },
      ],
    };
    expect(resolveL7Coverage(policy(), inputs)).toMatchObject({ state: 'unenforced' });
  });

  // Unread, the class may set the traffic type or bind another listener.
  it('names the unread classes where they could change the answer', () => {
    const inputs = {
      ...READY,
      waypoints: [withListeners([all, { protocol: 'HTTP', port: 15088 }])],
      services,
    };
    expect(resolveL7Coverage(policy(), inputs).state).toBe('covered');
    const unread = resolveL7Coverage(policy(), { ...inputs, gatewayClasses: null });
    expect(unread.state === 'unknown' && unread.reason).toBe(
      'whether infra/wp allows Services from namespace shop is not known, as the GatewayClasses could not be read'
    );
  });
});
