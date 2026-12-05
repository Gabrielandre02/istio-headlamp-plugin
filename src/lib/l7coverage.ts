import { K8s } from '@kinvolk/headlamp-plugin/lib';
import { listState } from './access';
import { trustDomainConditionPaths, trustDomainSupport } from './analyze';
import { dataPlaneUnknownReasonText, istiodVersions } from './controlPlaneParse';
import { useMeshStatus } from './detect';
import { useSidecarInjectors } from './injection';
import { L7Subject, resolveL7Coverage } from './l7decision';
import { useMeshConfig } from './meshConfig';
import { labelSelector, NO_POD_SELECTOR } from './policyScope';

export type { L7Coverage, L7Inputs, L7Subject } from './l7decision';
export { resolveL7Coverage } from './l7decision';

/**
 * Reads what the decision needs out of the cluster and hands it to
 * {@link resolveL7Coverage}. The judgement itself lives in a module with no
 * Headlamp imports, so it can be tested against the failure cases.
 */
export function useL7Coverage(policy: L7Subject) {
  const meshStatus = useMeshStatus();
  const {
    ambientEnabled,
    ztunnelUnknown,
    waypoints,
    gateways,
    gatewayUnknown,
    gatewayLoading,
    loading,
    istiod,
    istiodListState,
  } = meshStatus;
  const [namespaces, namespacesError] = K8s.ResourceClasses.Namespace.useList();
  const {
    rootNamespace,
    rootVerified,
    namespaceKnown,
    loading: meshConfigLoading,
  } = useMeshConfig();
  // Only a selector in the confirmed root crosses namespaces, so only then are
  // Pods read, and only the matching ones in the policy's own cluster. Hooks
  // cannot be skipped, so any other policy asks its own namespace for a label
  // no Pod carries: an empty answer that needs no cluster-wide access.
  const rootSelector =
    rootVerified &&
    policy.metadata.namespace === rootNamespace &&
    policy.attachmentKind === 'selector';
  const podQuery = K8s.ResourceClasses.Pod.useList({
    ...(policy.cluster ? { cluster: policy.cluster } : {}),
    ...(rootSelector
      ? { labelSelector: labelSelector(policy.selectorLabels) }
      : { namespace: policy.metadata.namespace, labelSelector: NO_POD_SELECTOR }),
  });
  const [pods] = podQuery;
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

  return resolveL7Coverage(policy, {
    trustDomainSupport: istiodTrustDomainSupport(istiod),
    ambientEnabled,
    ambientUnknown: ztunnelUnknown,
    ambientUnknownReasons: dataPlaneUnknownReasonText(meshStatus),
    // A list still on its way is not an unreadable one; null means both
    // below, so wait for it rather than report "could not be read". The
    // injectors and the mesh config decide the data plane and whether the
    // policy is mesh-wide, so judging before they answer flashed a firm verdict.
    loading:
      loading ||
      namespaceLoading ||
      (services === null && !servicesError) ||
      injectors.loading ||
      meshConfigLoading ||
      // The istiod version decides only source.trustDomain, so only such a
      // policy waits for it; an empty list before it answers is no version.
      (istiodListState === 'loading' && trustDomainConditionPaths(policy.spec?.rules).length > 0) ||
      (rootSelector && listState(podQuery) === 'loading'),
    waypoints,
    gateways,
    gatewayUnknown,
    gatewayLoading,
    namespaces: namespaceList,
    pods: pods as any,
    podsComplete: listState(podQuery) === 'complete',
    services: servicesError ? null : services,
    injectors,
    rootNamespace,
    rootVerified,
    controlPlaneNamespaceUnknown: !namespaceKnown,
  });
}

/**
 * Which proxies every running istiod hands trust domains to, from its image
 * tag (`istiodVersions`). A revision scaled to zero serves no proxy.
 */
export function istiodTrustDomainSupport(istiod: Array<{ jsonData?: any }> | undefined) {
  return trustDomainSupport(istiodVersions(istiod ?? []));
}
