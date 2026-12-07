import { K8s } from '@kinvolk/headlamp-plugin/lib';
import { KubeObject } from '@kinvolk/headlamp-plugin/lib/k8s/cluster';
import { useMemo } from 'react';
import { failuresIn, isIncomplete, ListState } from './access';
import {
  controlPlaneNamespace,
  controlPlaneNamespaceKnown,
  forbiddenDataPlaneNamespaces,
  hasRunningIstiod,
  isIstiod,
  ISTIOD_SELECTOR,
  istiodNamespaces,
  IstiodWhere,
  istiodWhere,
  runningIstiodNamespaces,
  runningMeshConfigNames,
  sharesMeshConfig,
  stoppedMeshConfigNames,
  withIstioSystem,
} from './controlPlaneParse';
import { ISTIO_SYSTEM_NAMESPACE } from './labels';
import { limitedOnlyBySettings, namespaceListed } from './readScope';
import { useCoveredList, useReadScope } from './useReadScope';

export * from './controlPlaneParse';

/** GKE's managed Cloud Service Mesh control plane, one per release channel. */
export class ControlPlaneRevision extends KubeObject<any> {
  static kind = 'ControlPlaneRevision';
  static apiName = 'controlplanerevisions';
  static apiVersion = ['mesh.cloud.google.com/v1beta1', 'mesh.cloud.google.com/v1alpha1'];
  static isNamespaced = true;
}

/**
 * The namespace istiod runs in, found from its `app=istiod` label across the
 * cluster; only a running istiod counts (`controlPlaneNamespace`). Accounts
 * that cannot list Deployments cluster-wide get `istio-system`, as before.
 * With `cluster`, only that cluster is read.
 */
export function useControlPlaneNamespace(cluster?: string): {
  namespace: string;
  /** Every namespace an istiod was found in, scaled to zero or not, `namespace` among them unless it is the fallback. */
  istiodNamespaces: string[];
  /** The namespaces a running istiod was found in. */
  runningNamespaces: string[];
  /** Mesh config ConfigMaps in `namespace` that no running istiod reads; see `stoppedMeshConfigNames`. */
  stoppedMeshConfigs: string[];
  /** Mesh config ConfigMaps the running istiods in `namespace` read; see `runningMeshConfigNames`. */
  runningMeshConfigs: string[];
  /** A running istiod in `namespace` merges in a shared mesh config; see `sharesMeshConfig`. */
  sharesMeshConfig: boolean;
  /** A managed control plane (GKE) serves the cluster, and no istiod was found. */
  managed: boolean;
  loading: boolean;
  /**
   * The lookup found no istiod and could have missed one: it failed somewhere
   * (403, 5xx, dropped), or cluster settings limited it to some namespaces.
   */
  unknown: boolean;
  /** The lookup answered in full, but cluster settings kept it from some namespaces. */
  limitedBySettings: boolean;
  /** How far `namespace`, and the mesh config read from it, is known; see `istiodWhere`. */
  where: IstiodWhere;
  /**
   * Only the cluster settings kept a running istiod from being found (`where`
   * is `hidden`), so `namespace` is the fallback and an istiod listed may be
   * one scaled to zero while the one serving the mesh is hidden.
   */
  istiodHidden: boolean;
  /** The lookup was refused with a 403 somewhere. */
  denied: boolean;
  /** `namespace` was found, not the fallback; see `controlPlaneNamespaceKnown`. */
  known: boolean;
  /** How far the cluster-wide lookup got; `loading` also while Headlamp probes the apiVersion. */
  discovery: ListState;
  forbiddenNamespaces: string[];
} {
  // With allowed namespaces set, Headlamp lists Deployments only there.
  const { query, list: coverage } = useCoveredList(K8s.ResourceClasses.Deployment, {
    labelSelector: ISTIOD_SELECTOR,
    cluster,
  });
  // Where the cluster-wide lookup fails, istiod may still be read in
  // istio-system, which takes precedence (`controlPlaneNamespace`). Listed as
  // useMeshStatus lists the control-plane namespace, so the two share it.
  const { query: systemQuery, list: systemList } = useCoveredList(K8s.ResourceClasses.Deployment, {
    namespace: ISTIO_SYSTEM_NAMESPACE,
    cluster,
  });
  const [found] = query;
  const [inSystem] = systemQuery;
  const lookup = coverage.state;
  const limitedBySettings = limitedOnlyBySettings(coverage);
  const istioSystemListed = namespaceListed(
    useReadScope().limitFor(cluster),
    ISTIO_SYSTEM_NAMESPACE
  );
  // A managed control plane runs no istiod here; useMeshStatus reads the same list.
  const { query: revisionQuery, list: revisionList } = useCoveredList(ControlPlaneRevision, {
    namespace: ISTIO_SYSTEM_NAMESPACE,
    cluster,
  });
  const managedFound = (revisionQuery.items?.length ?? 0) > 0;
  const revisionsLoading = revisionList.state === 'loading';

  return useMemo(() => {
    const istiods = withIstioSystem(found ?? [], (inSystem ?? []).filter(isIstiod));
    const errors = query.errors ?? [];
    const istiodFound = istiods.some(isIstiod);
    const runningIstiodFound = hasRunningIstiod(istiods);
    const forbidden = errors.some(error => error?.status === 403);
    const namespace = controlPlaneNamespace(istiods);
    const known = controlPlaneNamespaceKnown(runningIstiodFound, lookup);
    const where = istiodWhere({
      istiodFound,
      managedFound,
      runningIstiodFound,
      lookup,
      limitedBySettings,
      istioSystemListed,
      istioSystemRead:
        systemList.state === 'complete' ||
        failuresIn(query, { namespace: ISTIO_SYSTEM_NAMESPACE }).length === 0,
    });
    return {
      namespace,
      istiodNamespaces: istiodNamespaces(istiods),
      runningNamespaces: runningIstiodNamespaces(istiods),
      stoppedMeshConfigs: stoppedMeshConfigNames(istiods, namespace),
      runningMeshConfigs: runningMeshConfigNames(istiods, namespace),
      sharesMeshConfig: sharesMeshConfig(istiods, namespace),
      // Headlamp lists start from placeholder data, so isLoading stays false
      // while a failing request is retried; the list state does not.
      // With no istiod, whether a managed control plane serves the cluster decides `where`.
      // Where the lookup failed, istio-system may still settle the namespace.
      loading:
        query.isLoading ||
        lookup === 'loading' ||
        (!istiodFound && revisionsLoading) ||
        (isIncomplete(lookup) && !runningIstiodFound && systemList.state === 'loading'),
      unknown: !istiodFound && isIncomplete(lookup),
      limitedBySettings,
      where,
      istiodHidden: where === 'hidden',
      managed: managedFound && !istiodFound,
      denied: forbidden,
      known,
      discovery: lookup,
      forbiddenNamespaces: forbiddenDataPlaneNamespaces(errors),
    };
  }, [
    found,
    inSystem,
    systemList.state,
    query.errors,
    query.isLoading,
    lookup,
    limitedBySettings,
    istioSystemListed,
    managedFound,
    revisionsLoading,
  ]);
}
