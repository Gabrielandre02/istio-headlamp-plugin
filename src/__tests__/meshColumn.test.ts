import { describe, expect, it } from 'vitest';
import {
  MeshColumnData,
  podCellState,
  podStateFromPod,
  workloadCellState,
} from '../lib/meshColumn';
import { ListRequest, NO_LIMIT } from '../lib/readScope';

// The Mesh column's sort value comes from these, so they must give the badge
// the cell shows, namespace labels and list states included.
const obj = (metadata: any, spec: any = {}) =>
  ({ cluster: 'a', metadata, jsonData: { metadata, spec } } as any);
const ambientNs = obj({ name: 'shop', labels: { 'istio.io/dataplane-mode': 'ambient' } });
const plainPod = obj(
  { name: 'cart', namespace: 'shop', labels: { app: 'cart' } },
  {
    containers: [{ name: 'app' }],
  }
);
const noInjectors = { loading: false, injectors: [] };
const podsRequest: ListRequest = {
  namespaced: true,
  byName: false,
  probed: false,
  needs: 'all-namespaces',
};
const withPods = (query: unknown): MeshColumnData => ({
  namespaces: [ambientNs],
  injectors: noInjectors,
  pods: { query, request: podsRequest, clusters: ['a'], limitFor: () => NO_LIMIT },
});
const deployment = obj(
  { name: 'cart', namespace: 'shop' },
  { selector: { matchLabels: { app: 'cart' } } }
);

describe('podCellState', () => {
  it('reads the mode its namespace gives a pod with no labels of its own', () => {
    expect(podCellState(plainPod, { namespaces: [ambientNs], injectors: noInjectors }).mode).toBe(
      'ambient'
    );
  });

  it('is unknown while the namespace is not there', () => {
    expect(podCellState(plainPod, { namespaces: null, injectors: noInjectors }).mode).toBe(
      'unknown'
    );
  });
});

describe('podStateFromPod', () => {
  it('tells sidecar, enrolled ambient and other pods apart without their namespace', () => {
    const sidecar = obj(
      { name: 'a', namespace: 'shop' },
      { containers: [{ name: 'istio-proxy' }] }
    );
    const enrolled = obj({
      name: 'b',
      namespace: 'shop',
      annotations: { 'ambient.istio.io/redirection': 'enabled' },
    });
    expect(podStateFromPod(sidecar).mode).toBe('sidecar');
    expect(podStateFromPod(enrolled).mode).toBe('ambient');
    expect(podStateFromPod(plainPod).mode).toBe('out-of-mesh');
  });
});

describe('workloadCellState', () => {
  it('takes the mode of its pods', () => {
    const query = { items: [plainPod], errors: null, clusterResults: { a: {} } };
    expect(workloadCellState(deployment, withPods(query))?.mode).toBe('ambient');
  });

  it('is unknown while the pods are loading, and when they could not be read', () => {
    expect(workloadCellState(deployment, withPods({ items: null }))?.reason).toBe(
      'pods still loading'
    );
    const refused = {
      items: [],
      errors: [{ status: 403, cluster: 'a', namespace: 'shop' }],
      clusterResults: {},
    };
    expect(workloadCellState(deployment, withPods(refused))?.reason).toBe('pods not readable');
  });

  it('has no badge for a CronJob or a workload with no pods', () => {
    const cronJob = obj({ name: 'nightly', namespace: 'shop' });
    expect(workloadCellState(cronJob, withPods({ items: [] }))).toBeNull();
    const settled = { items: [], errors: null, clusterResults: { a: {} } };
    expect(workloadCellState(deployment, withPods(settled))).toBeNull();
  });
});
