import { K8s } from '@kinvolk/headlamp-plugin/lib';
import { useMemo } from 'react';
import { clusterScope, listState } from './access';
import {
  controlPlaneNamespace,
  controlPlaneNamespaceKnown,
  forbiddenDataPlaneNamespaces,
  isIstiod,
  ISTIOD_SELECTOR,
} from './controlPlaneParse';

export * from './controlPlaneParse';

/**
 * The namespace istiod runs in, found from its `app=istiod` label across the
 * cluster. Accounts that cannot list Deployments cluster-wide get
 * `istio-system`, as before. With `cluster`, only that cluster is read.
 */
export function useControlPlaneNamespace(cluster?: string): {
  namespace: string;
  loading: boolean;
  unknown: boolean;
  /** `namespace` was found, not the fallback; see `controlPlaneNamespaceKnown`. */
  known: boolean;
  forbiddenNamespaces: string[];
} {
  const query = K8s.ResourceClasses.Deployment.useList({
    labelSelector: ISTIOD_SELECTOR,
    ...clusterScope(cluster),
  });
  const [istiods] = query;
  const lookup = listState(query);

  return useMemo(() => {
    const errors = query.errors ?? [];
    const istiodFound = (istiods ?? []).some(isIstiod);
    const forbidden = errors.some(error => error?.status === 403);
    return {
      namespace: controlPlaneNamespace(istiods ?? []),
      loading: query.isLoading,
      unknown: !query.isLoading && !istiodFound && forbidden,
      known: controlPlaneNamespaceKnown(istiodFound, lookup),
      forbiddenNamespaces: forbiddenDataPlaneNamespaces(errors),
    };
  }, [istiods, query.errors, query.isLoading, lookup]);
}
