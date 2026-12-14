/**
 * The Mesh column added to Headlamp's Pod list. Headlamp v0.45 and v0.46
 * redraw a cell only when its column value changes, and search every column
 * whose value is text, so the value is the pod object itself.
 */
import { act, cleanup, render, screen } from '@testing-library/react';
import { createElement, ReactNode, startTransition, Suspense } from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { meshColumnsProcessor } from '../integration/tableColumns';
import { resetSharedZtunnelPresence } from '../lib/sharedZtunnelPresence';

const lists = vi.hoisted(() => ({
  Namespace: [] as any[],
  Pod: [] as any[],
  ReplicaSet: [] as any[],
}));
const ztunnel = vi.hoisted(() => vi.fn(() => 'missing'));
const scans = vi.hoisted(() => ({ count: 0 }));
vi.mock('../lib/mesh', async importOriginal => {
  const mesh = await importOriginal<typeof import('../lib/mesh')>();
  return {
    ...mesh,
    workloadPods: (...args: Parameters<typeof mesh.workloadPods>) => {
      scans.count++;
      return mesh.workloadPods(...args);
    },
  };
});

vi.mock('@kinvolk/headlamp-plugin/lib', () => ({
  K8s: { ResourceClasses: { Namespace: 'Namespace', Pod: 'Pod', ReplicaSet: 'ReplicaSet' } },
  Router: { createRouteURL: () => '/' },
}));
vi.mock('../resources/base', () => ({ IstioObject: class {} }));
vi.mock('../components/common/SpecSection', () => ({ LabelPairs: () => null }));
vi.mock('../lib/detect', () => ({ useZtunnelPresence: ztunnel }));
vi.mock('../lib/injection', () => ({ useSidecarInjectors: () => null }));
// Shaped like Headlamp's list result: it destructures, but is not an array.
vi.mock('../lib/useReadScope', () => ({
  // The items are those of this render, as in Headlamp's result.
  useCoveredList: (kind: 'Namespace' | 'Pod' | 'ReplicaSet') => {
    const items = lists[kind];
    return {
      query: {
        items,
        *[Symbol.iterator]() {
          yield items;
          yield null;
        },
      },
    };
  },
  useReadScope: () => ({ clusters: scope.clusters, limitFor: () => undefined }),
}));
const scope = vi.hoisted(() => ({ clusters: [] as string[] }));

const column = (id: string) =>
  meshColumnsProcessor.processor({ id, columns: [] }).find((c: any) => c.id === 'istio-mesh');

describe('Mesh column', () => {
  it('redraws the Pod cell whenever Headlamp replaces the pod', () => {
    const pod = { metadata: { name: 'a' } };
    const updated = { metadata: { name: 'a' } };
    const mesh = column('headlamp-pods');
    expect(mesh.getValue(pod)).toBe(pod);
    expect(mesh.getValue(updated)).not.toBe(mesh.getValue(pod));
  });

  it('keeps the column out of search and filter, and sorts it by function', () => {
    for (const id of ['headlamp-pods', 'headlamp-workloads']) {
      const mesh = column(id);
      expect(typeof mesh.getValue({})).not.toBe('string');
      expect(typeof mesh.sort).toBe('function');
      expect(mesh.disableFiltering).toBe(true);
    }
  });
});

describe('Mesh cells with no ztunnel in the cluster', () => {
  const namespace = {
    metadata: { name: 'shop', labels: { 'istio.io/dataplane-mode': 'ambient' } },
    jsonData: { metadata: { name: 'shop', labels: { 'istio.io/dataplane-mode': 'ambient' } } },
  };
  const pod = (name: string, redirection?: string) => {
    const metadata = {
      name,
      namespace: 'shop',
      labels: { app: 'reviews' },
      annotations: redirection ? { 'ambient.istio.io/redirection': redirection } : {},
    };
    const jsonData = {
      metadata,
      spec: { containers: [{ name: 'app' }] },
      status: { phase: 'Running', podIP: '10.0.0.1' },
    };
    return { metadata, jsonData, spec: jsonData.spec, status: jsonData.status };
  };
  beforeEach(() => {
    lists.Namespace = [namespace];
    lists.Pod = [];
    lists.ReplicaSet = [];
    ztunnel.mockClear();
    resetSharedZtunnelPresence();
  });

  it('warns on a Pod marked enrolled', () => {
    render(column('headlamp-pods').render(pod('a', 'enabled')));
    expect(screen.getByText('Ambient, no ztunnel')).toBeTruthy();
  });

  // Reading the mesh status per row costs; a Pod with no mark has no use for it.
  it('asks nothing about ztunnel for a Pod with no mark', () => {
    render(column('headlamp-pods').render(pod('b')));
    expect(ztunnel).not.toHaveBeenCalled();
    expect(screen.queryByText('Ambient, no ztunnel')).toBeNull();
  });

  it('warns on a workload with a Pod marked enrolled', () => {
    lists.Pod = [pod('a', 'enabled')];
    const workload = {
      metadata: { name: 'reviews', namespace: 'shop' },
      jsonData: { spec: { selector: { matchLabels: { app: 'reviews' } } } },
    };
    render(column('headlamp-workloads').render(workload));
    expect(screen.getByText('Ambient, no ztunnel')).toBeTruthy();
  });

  // Its selector matches, but another Deployment's ReplicaSet runs it.
  it('leaves out of a Deployment row a Pod another Deployment runs', () => {
    const theirs = pod('a', 'enabled');
    const ref = {
      apiVersion: 'apps/v1',
      kind: 'ReplicaSet',
      name: 'rs',
      uid: 'r2',
      controller: true,
    };
    (theirs.metadata as any).ownerReferences = [ref];
    lists.Pod = [theirs];
    lists.ReplicaSet = [
      {
        metadata: { name: 'rs', namespace: 'shop', uid: 'r2' },
        jsonData: {
          metadata: {
            ownerReferences: [{ kind: 'Deployment', name: 'other', uid: 'd2', controller: true }],
          },
        },
      },
    ];
    const workload = {
      metadata: { name: 'reviews', namespace: 'shop', uid: 'd1' },
      jsonData: { kind: 'Deployment', spec: { selector: { matchLabels: { app: 'reviews' } } } },
    };
    render(column('headlamp-workloads').render(workload));
    expect(screen.queryByText('Ambient, no ztunnel')).toBeNull();
    expect(screen.getByText('—')).toBeTruthy();
  });
});

describe('Mesh sort', () => {
  const ns = (name: string, labels: Record<string, string>, cluster = 'a') => ({
    cluster,
    metadata: { name, labels },
    jsonData: { metadata: { name, labels } },
  });
  const pod = (name: string, namespace: string, cluster = 'a') => {
    // istio-cni marks the pods it enrolled in ambient.
    const annotations: Record<string, string> =
      namespace === 'mesh' ? { 'ambient.istio.io/redirection': 'enabled' } : {};
    const metadata = { name, namespace, labels: { app: name }, annotations };
    const jsonData = { metadata, spec: { containers: [{ name: 'app' }] }, status: {} };
    return { cluster, metadata, jsonData, spec: jsonData.spec, status: jsonData.status };
  };
  const workload = (name: string, namespace: string) => ({
    cluster: 'a',
    metadata: { name, namespace },
    jsonData: { spec: { selector: { matchLabels: { app: name } } } },
  });
  beforeEach(() => {
    cleanup();
    lists.Namespace = [ns('mesh', { 'istio.io/dataplane-mode': 'ambient' }), ns('plain', {})];
    lists.Pod = [];
    lists.ReplicaSet = [];
    scope.clusters = ['a'];
    resetSharedZtunnelPresence();
  });

  it('orders Pods by the badge their cells show', () => {
    const mesh = column('headlamp-pods');
    const rows = [pod('out', 'plain'), pod('in', 'mesh')];
    render(mesh.render(rows[0]));
    const sorted = [...rows].sort(mesh.sort);
    expect(sorted.map(p => p.metadata.name)).toEqual(['in', 'out']);
  });

  // A sort compares each row many times; a workload's badge scans every pod.
  it('works a workload row out once per sort', () => {
    const mesh = column('headlamp-workloads');
    const rows = Array.from({ length: 50 }, (_, i) => workload(`w${i}`, i % 2 ? 'mesh' : 'plain'));
    lists.Pod = rows.map(w => pod(w.metadata.name, w.metadata.namespace));
    render(mesh.render(rows[0]));
    scans.count = 0;
    const sorted = [...rows].sort(mesh.sort);
    expect(scans.count).toBe(rows.length);
    expect(sorted[0].metadata.namespace).toBe('mesh');
  });

  it('forgets a cluster once its last cell is gone', () => {
    const mesh = column('headlamp-pods');
    const rows = [pod('out', 'plain'), pod('in', 'mesh')];
    const { unmount } = render(mesh.render(rows[0]));
    unmount();
    // Unlabelled rows compare equal, so the order is left as it was.
    expect([...rows].sort(mesh.sort).map(p => p.metadata.name)).toEqual(['out', 'in']);
  });

  // A page of cluster a's rows still sorts cluster b's rows on other pages.
  it("labels every selected cluster's rows, whichever cells are on screen", () => {
    scope.clusters = ['a', 'b'];
    lists.Namespace.push(ns('mesh', { 'istio.io/dataplane-mode': 'ambient' }, 'b'));
    lists.Namespace.push(ns('plain', {}, 'b'));
    const mesh = column('headlamp-pods');
    render(mesh.render(pod('x', 'plain')));
    const rows = [pod('out', 'plain', 'b'), pod('in', 'mesh', 'b')];
    expect([...rows].sort(mesh.sort).map(p => p.metadata.name)).toEqual(['in', 'out']);
  });

  it('keeps the lists when the cell that read them goes and another stays', () => {
    const mesh = column('headlamp-pods');
    const rows = [pod('out', 'plain'), pod('in', 'mesh')];
    const first = render(mesh.render(rows[0]));
    render(mesh.render(rows[1]));
    first.unmount();
    expect([...rows].sort(mesh.sort).map(p => p.metadata.name)).toEqual(['in', 'out']);
  });

  const enrolled = (name: string) => ({
    ...pod(name, 'mesh'),
    metadata: { ...pod(name, 'mesh').metadata, namespace: 'plain' },
  });

  // React may render and then drop a render, here a transition held back by
  // a sibling that suspends; the sort must not see what that render read.
  it('writes nothing while a cell renders', () => {
    const mesh = column('headlamp-workloads');
    const rows = [workload('one', 'plain'), workload('two', 'plain')];
    const Suspend = () => {
      throw new Promise(() => {});
    };
    const table = (...extra: ReactNode[]) =>
      createElement(Suspense, { fallback: null }, mesh.render(rows[0]), ...extra);
    lists.Pod = [pod('one', 'plain'), enrolled('two')];
    const { rerender } = render(table());
    lists.Pod = [enrolled('one'), pod('two', 'plain')];
    act(() => startTransition(() => rerender(table(createElement(Suspend)))));
    expect([...rows].sort(mesh.sort).map(w => w.metadata.name)).toEqual(['two', 'one']);
  });

  // The workload rows stay the same objects while their Pods change; the next
  // sort Headlamp runs must read the Pods as they are now.
  it('sorts by the lists as they are now, not as they were', () => {
    const mesh = column('headlamp-workloads');
    const rows = [workload('one', 'plain'), workload('two', 'plain')];
    lists.Pod = [pod('one', 'plain'), enrolled('two')];
    const { rerender } = render(mesh.render(rows[0]));
    expect([...rows].sort(mesh.sort).map(w => w.metadata.name)).toEqual(['two', 'one']);
    lists.Pod = [enrolled('one'), pod('two', 'plain')];
    rerender(mesh.render(rows[0]));
    expect([...rows].sort(mesh.sort).map(w => w.metadata.name)).toEqual(['one', 'two']);
  });
});
