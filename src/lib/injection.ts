import { K8s } from '@kinvolk/headlamp-plugin/lib';
import { KubeObject } from '@kinvolk/headlamp-plugin/lib/k8s/cluster';
import { useMemo } from 'react';
import { listState } from './access';
import {
  backendFailures,
  BackendList,
  failedClusters,
  injectorServiceNamespaces,
  InjectorState,
  injectorsWithBackends,
  namespaceInjectors,
} from './injectionParse';
import { ISTIO_SYSTEM_NAMESPACE } from './labels';

/** Matches no object: a list that has to run but is not needed. */
const NO_OBJECT = 'metadata.name=-';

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
 * having no injector.
 *
 * The Services the webhooks call, and the Deployments and EndpointSlices in
 * their namespaces, tell whether a running istiod is behind each one
 * (`injectorsWithBackends`). Each injector is judged from its own cluster
 * and namespace: until those lists answer there, or where they failed, the
 * verdict is the selectors' alone.
 */
export function useSidecarInjectors(): InjectorState {
  const query = MutatingWebhookConfiguration.useList();
  const { items, error, errors } = query;
  // While Headlamp probes the API the list is null with no error yet.
  const loading = items === null && !error;
  const injectors = useMemo(() => namespaceInjectors(items), [items]);
  // Keyed by value: the list is rebuilt whenever the webhooks refresh.
  const namespacesKey = injectorServiceNamespaces(injectors).join(',');
  const namespaces = useMemo(
    () => (namespacesKey ? namespacesKey.split(',') : []),
    [namespacesKey]
  );
  // Hooks cannot be skipped. With no Service to look up (no webhook yet, or
  // the list was refused), the lists ask for nothing: an empty namespace list
  // would list every namespace. A single namespace as a string shares the
  // cached list other hooks read.
  const backendQuery =
    namespaces.length === 0
      ? { namespace: ISTIO_SYSTEM_NAMESPACE, fieldSelector: NO_OBJECT }
      : { namespace: namespaces.length === 1 ? namespaces[0] : namespaces };
  const serviceQuery = K8s.ResourceClasses.Service.useList(backendQuery);
  const deploymentQuery = K8s.ResourceClasses.Deployment.useList(backendQuery);
  const sliceQuery = K8s.ResourceClasses.EndpointSlice.useList(backendQuery);
  const services = useBackendList(serviceQuery);
  const deployments = useBackendList(deploymentQuery);
  const endpointSlices = useBackendList(sliceQuery);
  return useMemo(() => {
    const failed = failedClusters([error, ...(errors ?? [])]);
    return {
      loading,
      injectors: injectorsWithBackends(injectors, services, deployments, endpointSlices),
      unreadableClusters: failed.clusters,
      unreadable: failed.unattributed,
    };
  }, [loading, injectors, error, errors, services, deployments, endpointSlices]);
}

/**
 * A backend `useList()` result as `injectorsWithBackends` reads it: `null`
 * while any of its requests is still loading, then what came back and where
 * it failed.
 */
function useBackendList(query: {
  items: unknown[] | null;
  error?: unknown;
  errors?: unknown[] | null;
  isLoading?: boolean;
  clusterResults?: Record<string, unknown> | null;
}): BackendList {
  const { items, error, errors, isLoading, clusterResults } = query;
  const pending = listState(query) === 'loading' || !!isLoading;
  // Headlamp keeps a result per cluster once it answers; the items of one
  // cluster arrive while another is still on its way.
  // Keyed by value: clusterResults is rebuilt on every render.
  const answeredKey = clusterResults ? Object.keys(clusterResults).sort().join(',') : undefined;
  return useMemo(
    () =>
      pending
        ? null
        : {
            items: (items ?? []) as any[],
            failures: backendFailures([error, ...(errors ?? [])]),
            ...(answeredKey !== undefined
              ? { answeredClusters: answeredKey ? answeredKey.split(',') : [] }
              : {}),
          },
    [pending, items, error, errors, answeredKey]
  );
}
