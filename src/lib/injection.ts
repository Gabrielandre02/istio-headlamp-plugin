import { KubeObject } from '@kinvolk/headlamp-plugin/lib/k8s/cluster';
import { useMemo } from 'react';
import { clusterScope } from './access';
import { failedClusters, InjectorState, namespaceInjectors } from './injectionParse';

/** Not in Headlamp's ResourceClasses, so declared here like ControlPlaneRevision. */
class MutatingWebhookConfiguration extends KubeObject<any> {
  static kind = 'MutatingWebhookConfiguration';
  static apiName = 'mutatingwebhookconfigurations';
  static apiVersion = 'admissionregistration.k8s.io/v1';
  static isNamespaced = false;
}

/**
 * The Istio webhooks that inject sidecars by namespace. Listing them is
 * cluster-scoped and often not permitted; the clusters whose list failed are
 * recorded so `injectionCheck` reports them as unverified rather than as
 * having no injector. With `cluster`, only that cluster's webhooks, so a
 * failure elsewhere cannot leave its namespaces unverified.
 */
export function useSidecarInjectors(cluster?: string): InjectorState {
  const query = MutatingWebhookConfiguration.useList(clusterScope(cluster));
  const { items, error, errors } = query;
  // While Headlamp probes the API the list is null with no error yet.
  const loading = items === null && !error;
  return useMemo(() => {
    const failed = failedClusters([error, ...(errors ?? [])]);
    return {
      loading,
      injectors: namespaceInjectors(items),
      unreadableClusters: failed.clusters,
      unreadable: failed.unattributed,
    };
  }, [loading, items, error, errors]);
}
