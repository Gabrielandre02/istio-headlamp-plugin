import { K8s } from '@kinvolk/headlamp-plugin/lib';
import { useMemo } from 'react';
import { isIncomplete, ListState, listState } from './access';
import {
  controlPlaneNamespace,
  controlPlaneNamespaceKnown,
  forbiddenDataPlaneNamespaces,
  hasRunningIstiod,
  isIstiod,
  ISTIOD_SELECTOR,
  istiodNamespaces,
  runningMeshConfigNames,
  stoppedMeshConfigNames,
} from './controlPlaneParse';

export * from './controlPlaneParse';

/**
 * The namespace istiod runs in, found from its `app=istiod` label across the
 * cluster; only a running istiod counts (`controlPlaneNamespace`). Accounts
 * that cannot list Deployments cluster-wide get `istio-system`, as before.
 */
export function useControlPlaneNamespace(): {
  namespace: string;
  /** Every namespace an istiod was found in, scaled to zero or not, `namespace` among them unless it is the fallback. */
  istiodNamespaces: string[];
  /** Mesh config ConfigMaps in `namespace` that no running istiod reads; see `stoppedMeshConfigNames`. */
  stoppedMeshConfigs: string[];
  /** Mesh config ConfigMaps the running istiods in `namespace` read; see `runningMeshConfigNames`. */
  runningMeshConfigs: string[];
  loading: boolean;
  /** The lookup failed somewhere (403, 5xx, dropped) and found no istiod. */
  unknown: boolean;
  /** The lookup was refused with a 403 somewhere. */
  denied: boolean;
  /** `namespace` was found, not the fallback; see `controlPlaneNamespaceKnown`. */
  known: boolean;
  /** How far the cluster-wide lookup got; `loading` also while Headlamp probes the apiVersion. */
  discovery: ListState;
  forbiddenNamespaces: string[];
} {
  const query = K8s.ResourceClasses.Deployment.useList({ labelSelector: ISTIOD_SELECTOR });
  const [istiods] = query;
  const lookup = listState(query);

  return useMemo(() => {
    const errors = query.errors ?? [];
    const istiodFound = (istiods ?? []).some(isIstiod);
    const runningIstiodFound = hasRunningIstiod(istiods ?? []);
    const forbidden = errors.some(error => error?.status === 403);
    const namespace = controlPlaneNamespace(istiods ?? []);
    return {
      namespace,
      istiodNamespaces: istiodNamespaces(istiods ?? []),
      stoppedMeshConfigs: stoppedMeshConfigNames(istiods ?? [], namespace),
      runningMeshConfigs: runningMeshConfigNames(istiods ?? [], namespace),
      // Headlamp lists start from placeholder data, so isLoading stays false
      // while a failing request is retried; the list state does not.
      loading: query.isLoading || lookup === 'loading',
      unknown: !istiodFound && isIncomplete(lookup),
      denied: forbidden,
      known: controlPlaneNamespaceKnown(runningIstiodFound, lookup),
      discovery: lookup,
      forbiddenNamespaces: forbiddenDataPlaneNamespaces(errors),
    };
  }, [istiods, query.errors, query.isLoading, lookup]);
}
