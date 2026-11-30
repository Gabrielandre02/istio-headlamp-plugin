import { K8s } from '@kinvolk/headlamp-plugin/lib';
import { useMeshStatus } from './detect';
import { useSidecarInjectors } from './injection';
import { L7Subject, resolveL7Coverage } from './l7decision';
import { useMeshConfig } from './meshConfig';

export type { L7Coverage, L7Inputs, L7Subject } from './l7decision';
export { resolveL7Coverage } from './l7decision';

/**
 * Reads what the decision needs out of the cluster and hands it to
 * {@link resolveL7Coverage}. The judgement itself lives in a module with no
 * Headlamp imports, so it can be tested against the failure cases.
 */
export function useL7Coverage(policy: L7Subject) {
  const {
    ambientEnabled,
    ztunnelUnknown,
    dataPlaneForbiddenNamespaces,
    waypoints,
    gateways,
    gatewayUnknown,
    gatewayLoading,
    loading,
  } = useMeshStatus();
  const [namespaces, namespacesError] = K8s.ResourceClasses.Namespace.useList();
  // Accounts limited to their own namespaces cannot list them all, but can
  // usually read the policy's own, which is all a selector policy needs. It
  // is read from the policy's cluster, where the same name means that one.
  const policyNsQuery = K8s.ResourceClasses.Namespace.useGet(
    policy.metadata.namespace ?? '',
    undefined,
    policy.cluster ? { cluster: policy.cluster } : undefined
  );
  const [policyNs, policyNsError] = policyNsQuery;
  const namespaceList = namespacesError ? (policyNs ? [policyNs] : null) : namespaces;
  const namespaceLoading =
    (namespaces === null && !namespacesError) ||
    (Boolean(namespacesError) && policyNs === null && !policyNsError);
  const [services, servicesError] = K8s.ResourceClasses.Service.useList({
    namespace: policy.metadata.namespace,
  });
  // A selector policy is enforced by whichever data plane its namespace uses.
  const injectors = useSidecarInjectors();
  const { rootNamespace, rootVerified, loading: meshConfigLoading } = useMeshConfig();

  return resolveL7Coverage(policy, {
    ambientEnabled,
    ambientUnknown: ztunnelUnknown,
    ambientUnknownNamespaces: dataPlaneForbiddenNamespaces,
    // A list still on its way is not an unreadable one; null means both
    // below, so wait for it rather than report "could not be read". The
    // injectors and the mesh config decide the data plane and whether the
    // policy is mesh-wide, so judging before they answer flashed a firm verdict.
    loading:
      loading ||
      namespaceLoading ||
      (services === null && !servicesError) ||
      injectors.loading ||
      meshConfigLoading,
    waypoints,
    gateways,
    gatewayUnknown,
    gatewayLoading,
    namespaces: namespaceList,
    services: servicesError ? null : services,
    injectors,
    rootNamespace,
    rootVerified,
  });
}
