import { KubeObject } from '@kinvolk/headlamp-plugin/lib/k8s/cluster';
import { useMemo } from 'react';
import { InjectorState, namespaceInjectors } from './injectionParse';

/** Not in Headlamp's ResourceClasses, so declared here like ControlPlaneRevision. */
class MutatingWebhookConfiguration extends KubeObject<any> {
  static kind = 'MutatingWebhookConfiguration';
  static apiName = 'mutatingwebhookconfigurations';
  static apiVersion = 'admissionregistration.k8s.io/v1';
  static isNamespaced = false;
}

/**
 * The Istio webhooks that inject sidecars by namespace. Listing them is
 * cluster-scoped and often not permitted; a failed read leaves the injectors
 * empty, which `injectionCheck` reports as unverified rather than as none.
 */
export function useSidecarInjectors(): InjectorState {
  const [items, error] = MutatingWebhookConfiguration.useList();
  // While Headlamp probes the API the list is null with no error yet.
  const loading = items === null && !error;
  return useMemo(() => ({ loading, injectors: namespaceInjectors(items) }), [loading, items]);
}
