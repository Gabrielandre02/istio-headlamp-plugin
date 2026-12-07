import { KubeObject } from '@kinvolk/headlamp-plugin/lib/k8s/cluster';
import { InjectorState } from './injectionParse';
import { AMBIENT_REDIRECTION } from './labels';
import { MeshState, namespaceOf, podMeshState, workloadMeshState, workloadPods } from './mesh';
import { ListRequest, NamespaceLimit, readFor } from './readScope';

/** What a Mesh cell reads through its hooks, so the badge can be worked out without them. */
export interface MeshColumnData {
  namespaces: KubeObject[] | null;
  injectors: InjectorState;
  /** The Pod list, for the workloads table only. */
  pods?: {
    query: unknown;
    request: ListRequest;
    clusters: readonly string[];
    limitFor: (cluster: string) => NamespaceLimit;
  };
}

/** The badge of a row on the Pods list. */
export function podCellState(pod: KubeObject, data: MeshColumnData): MeshState {
  return podMeshState(pod, namespaceOf(pod, data.namespaces) as any, data.injectors);
}

/**
 * The badge from the pod alone, for when no cell has rendered yet. Headlamp
 * works out a row's sort and search value once, often before the cells have
 * their data, and keeps it until the list changes. A pod with no sidecar that
 * Istio has not enrolled in ambient is out of the mesh, as its badge will say
 * in all but a few cases (an ambient namespace Istio has not enrolled it in yet,
 * an unreadable namespace).
 */
export function podStateFromPod(pod: KubeObject): MeshState {
  const state = podMeshState(pod);
  if (state.mode !== 'unknown') return state;
  const enrolled = pod.metadata.annotations?.[AMBIENT_REDIRECTION] === 'enabled';
  return { mode: enrolled ? 'ambient' : 'out-of-mesh', reason: 'from the pod alone' };
}

/** The badge of a row on the workloads list, or null for "—": no pods to judge. */
export function workloadCellState(workload: KubeObject, data: MeshColumnData): MeshState | null {
  // A CronJob has no selector and never runs pods of its own.
  if (!(workload.jsonData as any)?.spec?.selector || !data.pods) return null;
  const { query, request, clusters, limitFor } = data.pods;
  const pods = (query as { items?: KubeObject[] | null } | null)?.items ?? null;
  const ns = namespaceOf(workload, data.namespaces);
  const state = pods && workloadMeshState(workloadPods(workload, pods), ns as any, data.injectors);
  if (state) return state;
  // A failed list can still hold the pods of the namespaces that answered, so
  // finding none here does not mean the workload has none. Only this
  // workload's own cluster and namespace decide, listed one at a time.
  const read = readFor(
    query,
    request,
    { cluster: workload.cluster, namespace: workload.metadata.namespace ?? '' },
    clusters,
    limitFor
  );
  if (read === 'unreadable' || read === 'partial') {
    return { mode: 'unknown', reason: 'pods not readable' };
  }
  // "—" means no pods; until the list arrives we do not know that yet. Listed
  // a namespace at a time, it holds some namespaces' pods before the rest.
  if (!pods || read === 'loading') {
    return { mode: 'unknown', reason: 'pods still loading' };
  }
  return null;
}
