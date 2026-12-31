import { K8s } from '@kinvolk/headlamp-plugin/lib';
import { KubeObject } from '@kinvolk/headlamp-plugin/lib/k8s/cluster';
import { Typography } from '@mui/material';
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useState,
  useSyncExternalStore,
} from 'react';
import { MESH_STYLE, MeshBadge } from '../components/common/Badges';
import { useSidecarInjectors } from '../lib/injection';
import {
  ambientCaptureOf,
  meshBadgeText,
  MeshState,
  namespaceOf,
  podMeshState,
  unsureOwnerState,
  workloadMeshState,
  workloadPods,
} from '../lib/mesh';
import { readFor, requestOf } from '../lib/readScope';
import { useReadZtunnelPresence, useSharedZtunnelPresence } from '../lib/sharedZtunnelPresence';
import { useCoveredList, useReadScope } from '../lib/useReadScope';
import type { ZtunnelPresence } from '../lib/ztunnelPresence';

/**
 * Adds a "Mesh" column to Headlamp's own Pod and workload lists.
 *
 * Only tables that declare an ID can be targeted, which today means
 * `headlamp-pods` and `headlamp-workloads`. Namespace and Service lists do not
 * set one, so those views get the information through their details sections
 * instead.
 */

/**
 * Each selected cluster's lists, per table, for the Mesh sort: Headlamp calls
 * a sort function outside any component, so it cannot read the lists itself.
 * One cell of the table, its host, mounts a reader per selected cluster
 * (`SortData`), so every row has its lists whichever cells are on screen. The
 * readers write here from effects, never while rendering, and take their
 * entry with them when the table's last cell goes.
 */
type Table = 'pods' | 'workloads';
const sortData: Record<Table, Map<string, object>> = { pods: new Map(), workloads: new Map() };

interface Hosting {
  users: Set<symbol>;
  host?: symbol;
  listeners: Set<() => void>;
}
const hosting: Record<Table, Hosting> = {
  pods: { users: new Set(), listeners: new Set() },
  workloads: { users: new Set(), listeners: new Set() },
};

function setHost(h: Hosting, host: symbol | undefined) {
  h.host = host;
  h.listeners.forEach(listener => listener());
}

/** Whether this cell mounts the table's readers; the next cell takes over when it goes. */
function useIsHost(table: Table): boolean {
  const h = hosting[table];
  const [id] = useState(() => Symbol(table));
  useLayoutEffect(() => {
    h.users.add(id);
    if (!h.host) setHost(h, id);
    return () => {
      h.users.delete(id);
      if (h.host === id) setHost(h, h.users.values().next().value);
    };
  }, [h, id]);
  const subscribe = useCallback(
    (listener: () => void) => {
      h.listeners.add(listener);
      return () => void h.listeners.delete(listener);
    },
    [h]
  );
  return useSyncExternalStore(subscribe, () => h.host === id);
}

function usePublish(table: Table, cluster: string, data: object) {
  useEffect(() => void sortData[table].set(cluster, data), [table, cluster, data]);
  useEffect(() => () => void sortData[table].delete(cluster), [table, cluster]);
}

/**
 * The sort also needs the ztunnel presence the enrolled cells read. Only the
 * readers follow it, so a change does not redraw every row.
 */
function useWithZtunnel<T extends object>(cluster: string, data: T): T & SortZtunnel {
  const ztunnel = useReadZtunnelPresence(cluster);
  return useMemo(() => ({ ...data, ztunnel }), [data, ztunnel]);
}

function PodSortData({ cluster }: { cluster: string }) {
  usePublish('pods', cluster, useWithZtunnel(cluster, usePodData(cluster)));
  return null;
}

function WorkloadSortData({ cluster }: { cluster: string }) {
  usePublish('workloads', cluster, useWithZtunnel(cluster, useWorkloadData(cluster)));
  return null;
}

/** The readers of every selected cluster, mounted by the table's host cell. */
function SortData({ table }: { table: Table }) {
  const { clusters } = useReadScope();
  const Reader = table === 'pods' ? PodSortData : WorkloadSortData;
  return (
    <>
      {clusters.map(cluster => (
        <Reader key={cluster} cluster={cluster} />
      ))}
    </>
  );
}

interface PodData {
  namespaces: KubeObject[] | null;
  injectors: ReturnType<typeof useSidecarInjectors>;
}

/** The ztunnel presence as the enrolled rows on screen read it, for the sort. */
interface SortZtunnel {
  ztunnel?: ZtunnelPresence;
}

function usePodData(cluster: string): PodData {
  // react-query dedupes this across every cell in the table.
  const [namespaces] = useCoveredList(K8s.ResourceClasses.Namespace).query;
  const injectors = useSidecarInjectors(cluster);
  // Kept while the lists stay the same, so a sort's labels outlive it.
  return useMemo(() => ({ namespaces, injectors }), [namespaces, injectors]);
}

const podState = (pod: KubeObject, d: PodData, ztunnel?: ZtunnelPresence) =>
  podMeshState(pod, namespaceOf(pod, d.namespaces) as any, d.injectors, ztunnel);

function PodMeshCell({ pod }: { pod: KubeObject }) {
  const data = usePodData(pod.cluster);
  // Only a pod istio-cni marked enrolled needs to know whether ztunnel runs:
  // the mark and the redirection stay when ztunnel is removed.
  const enrolled = ambientCaptureOf(pod) === 'enabled';
  const { presence, probe } = useSharedZtunnelPresence(pod.cluster, enrolled);
  const host = useIsHost('pods');
  return (
    <>
      {probe}
      {host && <SortData table="pods" />}
      <MeshBadge state={podState(pod, data, enrolled ? presence : undefined)} />
    </>
  );
}

interface WorkloadData extends PodData {
  podQuery: ReturnType<typeof useCoveredList>['query'];
  replicaSetQuery: ReturnType<typeof useCoveredList>['query'];
  clusters: string[];
  limitFor: ReturnType<typeof useReadScope>['limitFor'];
}

function useWorkloadData(cluster: string): WorkloadData {
  const [namespaces] = useCoveredList(K8s.ResourceClasses.Namespace).query;
  // Headlamp's workload page lists every pod for its charts, so this reads
  // the same cached list instead of asking again for each row.
  const { query: podQuery } = useCoveredList(K8s.ResourceClasses.Pod);
  // The same list the workload page shows, so no request of its own.
  const { query: replicaSetQuery } = useCoveredList(K8s.ResourceClasses.ReplicaSet);
  const { clusters, limitFor } = useReadScope();
  const injectors = useSidecarInjectors(cluster);
  return useMemo(
    () => ({ namespaces, injectors, podQuery, replicaSetQuery, clusters, limitFor }),
    [namespaces, injectors, podQuery, replicaSetQuery, clusters, limitFor]
  );
}

/**
 * A workload row's badge from the lists its cell reads, or null for "—". An
 * enrolled workload's badge also depends on ztunnel, which the cell adds.
 */
function workloadState(workload: KubeObject, d: WorkloadData & SortZtunnel) {
  const ns = namespaceOf(workload, d.namespaces) as any;
  const [pods] = d.podQuery;
  const [replicaSets] = d.replicaSetQuery;
  // A CronJob has no selector and never runs pods of its own.
  if (!(workload.jsonData as any)?.spec?.selector) {
    return { state: null, own: [], ns, enrolled: false };
  }
  const scope = { cluster: workload.cluster, namespace: workload.metadata.namespace ?? '' };
  // Only a Deployment's pods are tied through a ReplicaSet.
  const replicaSetRead =
    (workload.jsonData as any)?.kind === 'Deployment'
      ? readFor(
          d.replicaSetQuery,
          requestOf(K8s.ResourceClasses.ReplicaSet, []),
          scope,
          d.clusters,
          d.limitFor
        )
      : 'complete';
  const { pods: own, unsure } = pods
    ? workloadPods(workload, pods, {
        items: replicaSets,
        complete: replicaSetRead === 'complete',
      })
    : { pods: [], unsure: 0 };
  const result = (state: MeshState | null, enrolled = false) => ({ state, own, ns, enrolled });
  if (unsure > 0) return result(unsureOwnerState(unsure, replicaSetRead === 'loading'));
  if (own.some(pod => ambientCaptureOf(pod) === 'enabled')) {
    return result(workloadMeshState(own, ns, d.injectors, d.ztunnel) ?? null, true);
  }
  const state = pods && workloadMeshState(own, ns, d.injectors);
  if (state) return result(state);
  // A failed list can still hold the pods of the namespaces that answered, so
  // finding none here does not mean the workload has none. Only this
  // workload's own cluster and namespace decide, listed one at a time.
  const read = readFor(
    d.podQuery,
    requestOf(K8s.ResourceClasses.Pod, []),
    scope,
    d.clusters,
    d.limitFor
  );
  if (read === 'unreadable' || read === 'partial') {
    return result({ mode: 'unknown', reason: 'pods not readable' });
  }
  // "—" means no pods; until the list arrives we do not know that yet. Listed
  // a namespace at a time, it holds some namespaces' pods before the rest.
  if (!pods || read === 'loading') {
    return result({ mode: 'unknown', reason: 'pods still loading' });
  }
  return result(null);
}

function WorkloadMeshCell({ workload }: { workload: KubeObject }) {
  const data = useWorkloadData(workload.cluster);
  const { state, own, ns, enrolled } = workloadState(workload, data);
  const { presence, probe } = useSharedZtunnelPresence(workload.cluster, enrolled);
  const host = useIsHost('workloads');
  const shown = enrolled ? workloadMeshState(own, ns, data.injectors, presence) : state;
  return (
    <>
      {probe}
      {host && <SortData table="workloads" />}
      {shown ? (
        <MeshBadge state={shown} />
      ) : (
        !enrolled && (
          <Typography variant="body2" color="text.disabled">
            —
          </Typography>
        )
      )}
    </>
  );
}

/**
 * Sorts rows by the badge label. A sort compares each row many times, and a
 * workload's badge scans every pod, so each row's label is worked out once
 * per snapshot. A reader publishes a new snapshot only when its lists change,
 * so a label lasts across sorts but never outlives the data it came from.
 *
 * shortcut: Headlamp re-sorts only when the rows, the columns or the sort
 * change, so a Namespace or injector change alone shows in the next sort;
 * a plugin has no way to ask the table to sort again.
 *
 * shortcut: ztunnel presence is read only by enrolled rows on screen, so with
 * none on screen a row with no ztunnel sorts as plain Ambient; reading it for
 * every cluster would cost a request on clusters with no ambient pods.
 */
const labels = new WeakMap<object, WeakMap<object, string>>();

function sortByLabel<T extends object>(
  table: Table,
  stateOf: (item: any, d: T) => MeshState | null
) {
  const labelOf = (item: any): string => {
    const data = sortData[table].get(item.cluster) as T | undefined;
    // Until its cluster's lists are read, a row sorts first, unlabelled.
    if (!data) return '';
    let byItem = labels.get(data);
    if (!byItem) labels.set(data, (byItem = new WeakMap()));
    let label = byItem.get(item);
    if (label === undefined) {
      const state = stateOf(item, data);
      byItem.set(
        item,
        (label = state ? meshBadgeText(state, MESH_STYLE[state.mode].label).label : '—')
      );
    }
    return label;
  };
  return (a: any, b: any) => labelOf(a).localeCompare(labelOf(b));
}

/**
 * Headlamp v0.45 and v0.46 redraw a cell only when its column value changes
 * (MemoCell in components/common/Table/Table.tsx; main also compares the
 * row). The value is the row's object itself, which Headlamp replaces on
 * every watch update (KubeList.applyUpdate), so the badge follows the pod.
 * Not being text, it stays out of the search box (TanStack searches only
 * string and number columns), and filtering on it is off; `sort` orders by
 * the badge instead. Not being text, it also makes the first click sort
 * descending (TanStack's getAutoSortDir), and Headlamp passes no
 * `sortDescFirst` through to change that.
 */
const meshColumn = (render: (item: any) => JSX.Element, sort: (a: any, b: any) => number) => ({
  id: 'istio-mesh',
  label: 'Mesh',
  getValue: (item: any) => item,
  sort,
  disableFiltering: true,
  render,
  gridTemplate: 'min-content',
});

export const meshColumnsProcessor = {
  id: 'istio-headlamp-plugin-mesh-column',
  processor: ({ id, columns }: { id: string; columns: any[] }) => {
    if (columns.some((c: any) => c?.id === 'istio-mesh')) return columns;

    if (id === 'headlamp-pods') {
      return insertBeforeAge(
        columns,
        meshColumn(
          item => <PodMeshCell pod={item} />,
          sortByLabel<PodData & SortZtunnel>('pods', (pod, d) =>
            podState(pod, d, ambientCaptureOf(pod) === 'enabled' ? d.ztunnel : undefined)
          )
        )
      );
    }
    if (id === 'headlamp-workloads') {
      return insertBeforeAge(
        columns,
        meshColumn(
          item => <WorkloadMeshCell workload={item} />,
          sortByLabel<WorkloadData & SortZtunnel>('workloads', (w, d) => workloadState(w, d).state)
        )
      );
    }
    return columns;
  },
};

/** Keep "Age" last, where people expect it. */
function insertBeforeAge(columns: any[], column: any): any[] {
  const ageIndex = columns.findIndex((c: any) => c === 'age' || c?.id === 'age');
  if (ageIndex < 0) return [...columns, column];
  return [...columns.slice(0, ageIndex), column, ...columns.slice(ageIndex)];
}
