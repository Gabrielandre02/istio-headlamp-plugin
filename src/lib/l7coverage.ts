import { K8s } from '@kinvolk/headlamp-plugin/lib';
import { trustDomainConditionPaths } from './analyze';
import { dataPlaneUnknownReasonText } from './controlPlaneParse';
import { useMeshStatus } from './detect';
import { useSidecarInjectors } from './injection';
import { istiodTrustDomainSupport, L7Subject, resolveL7Coverage } from './l7decision';
import { NO_OBJECT } from './labels';
import { useMeshConfig } from './meshConfig';
import { labelSelector, NO_POD_SELECTOR } from './policyScope';
import { namespaceListed } from './readScope';
import { useCoveredList, useReadScope } from './useReadScope';

export type { L7Coverage, L7Inputs, L7Subject } from './l7decision';
export { resolveL7Coverage } from './l7decision';

/**
 * Reads what the decision needs out of the cluster and hands it to
 * {@link resolveL7Coverage}. The judgement itself lives in a module with no
 * Headlamp imports, so it can be tested against the failure cases.
 */
export function useL7Coverage(policy: L7Subject) {
  // The policy's own cluster: another selected cluster is another mesh.
  const meshStatus = useMeshStatus(policy.cluster);
  const {
    ambientEnabled,
    ztunnelUnknown,
    waypoints,
    gateways,
    gatewayUnknown,
    gatewayLoading,
    loading,
    istiodListState,
  } = meshStatus;
  const [namespaces, namespacesError] = useCoveredList(K8s.ResourceClasses.Namespace, {
    cluster: policy.cluster,
  }).query;
  const {
    rootNamespace,
    rootVerified,
    where,
    loading: meshConfigLoading,
  } = useMeshConfig(policy.cluster);
  // Only a selector in the confirmed root crosses namespaces, so only then are
  // Pods read, and only the matching ones in the policy's own cluster. Hooks
  // cannot be skipped, so any other policy asks its own namespace for a label
  // no Pod carries: an empty answer that needs no cluster-wide access.
  const rootSelector =
    rootVerified &&
    policy.metadata.namespace === rootNamespace &&
    policy.attachmentKind === 'selector';
  const inCluster = policy.cluster ? { cluster: policy.cluster } : {};
  const { query: podQuery, list: podList } = useCoveredList(K8s.ResourceClasses.Pod, {
    ...inCluster,
    ...(rootSelector
      ? { labelSelector: labelSelector(policy.selectorLabels) }
      : { namespace: policy.metadata.namespace, labelSelector: NO_POD_SELECTOR }),
  });
  const podState = podList.state;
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
  // A namespace the cluster settings leave out lists no Service, which would
  // read as a targetRef to a Service that does not exist.
  const { query: serviceQuery, list: serviceList } = useCoveredList(K8s.ResourceClasses.Service, {
    ...inCluster,
    namespace: policy.metadata.namespace,
  });
  const [services] = serviceQuery;
  // A GatewayClass may set the traffic a waypoint handles and bind its inbound
  // traffic to another listener; only a Service target reaches a waypoint so.
  const targetsServices = (policy.targetRefs ?? []).some(t => (t.kind ?? 'Service') === 'Service');
  const { query: classQuery, list: classList } = useCoveredList(K8s.ResourceClasses.GatewayClass, {
    ...inCluster,
    ...(targetsServices ? {} : { fieldSelector: NO_OBJECT }),
  });
  // A selector policy is enforced by whichever data plane its namespace uses.
  const injectors = useSidecarInjectors(policy.cluster);
  const limit = useReadScope().limitFor(policy.cluster);

  return resolveL7Coverage(policy, {
    trustDomainSupport: istiodTrustDomainSupport(meshStatus),
    gatewayClasses: classList.state === 'complete' ? classQuery.items : null,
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
      serviceList.state === 'loading' ||
      classList.state === 'loading' ||
      injectors.loading ||
      meshConfigLoading ||
      // The istiod version decides only source.trustDomain, so only such a
      // policy waits for it; an empty list before it answers is no version.
      (istiodListState === 'loading' && trustDomainConditionPaths(policy.spec?.rules).length > 0) ||
      (rootSelector && podState === 'loading'),
    waypoints,
    gateways,
    gatewayUnknown,
    gatewayLoading,
    namespaceListed: ns => namespaceListed(limit, ns),
    namespaces: namespaceList,
    pods: pods as any,
    podsComplete: podState === 'complete',
    services: serviceList.state === 'complete' ? services : null,
    injectors,
    rootNamespace,
    rootVerified,
    istiodWhere: where,
  });
}
