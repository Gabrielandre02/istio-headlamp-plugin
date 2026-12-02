/**
 * Which AuthorizationPolicies apply to traffic addressed to a Service.
 *
 * Four attachments reach it, and a list that shows only the first understates
 * what is in force:
 *
 *  - a targetRef naming the Service itself;
 *  - a targetRef naming the waypoint Gateway the Service is enrolled with,
 *    which applies to everything that waypoint handles, this Service included;
 *  - a root-namespace targetRef naming the waypoint's GatewayClass;
 *  - a policy with neither selector nor targetRef, in the Service's namespace
 *    or in the mesh root namespace, which applies mesh-wide.
 *
 * Selector-based policies match pods, not Services, so they are left to the
 * Pod page.
 */
import { hasProgrammedAddress } from './l7decision';
import { WAYPOINT_FOR } from './labels';

export interface PolicyLike {
  metadata: { namespace?: string };
  targetRefs: Array<{ group?: string; kind?: string; name?: string; namespace?: string }>;
  attachmentKind: 'targetRef' | 'selector' | 'namespace';
}

export interface ServiceTarget {
  name: string;
  namespace: string;
  rootNamespace: string;
  /** The waypoint the Service is enrolled with, when it has a live binding. */
  waypoint?: { name: string; namespace: string; gatewayClassName?: string };
}

export function policiesForService<P extends PolicyLike>(policies: P[], svc: ServiceTarget): P[] {
  return policies.filter(p => {
    const policyNs = p.metadata.namespace;
    if (p.attachmentKind === 'namespace') {
      return policyNs === svc.namespace || policyNs === svc.rootNamespace;
    }
    if (p.attachmentKind !== 'targetRef') return false;
    return p.targetRefs.some(r => {
      const refNs = r.namespace ?? policyNs;
      const kind = r.kind ?? 'Service';
      if (kind === 'Service') return r.name === svc.name && refNs === svc.namespace;
      if (kind === 'Gateway' && svc.waypoint) {
        return (
          r.name === svc.waypoint.name &&
          refNs === svc.waypoint.namespace &&
          (r.group === undefined || r.group === 'gateway.networking.k8s.io')
        );
      }
      if (kind === 'GatewayClass' && svc.waypoint?.gatewayClassName) {
        return (
          policyNs === svc.rootNamespace &&
          r.group === 'gateway.networking.k8s.io' &&
          r.namespace === undefined &&
          r.name === svc.waypoint.gatewayClassName
        );
      }
      return false;
    });
  });
}

interface GatewayListener {
  port?: number;
  protocol?: string;
  allowedRoutes?: {
    namespaces?: {
      from?: string;
      selector?: { matchLabels?: Record<string, string>; matchExpressions?: unknown[] };
    };
  };
}

export interface WaypointGateway {
  metadata: {
    name?: string;
    namespace?: string;
    generation?: number;
    labels?: Record<string, string>;
  };
  jsonData?: {
    spec?: { gatewayClassName?: string; listeners?: GatewayListener[] };
    status?: {
      addresses?: unknown[];
      conditions?: Array<{ type?: string; status?: string; observedGeneration?: number }>;
    };
  };
}

export type WaypointUse =
  /** Service traffic goes through this waypoint, of this class. */
  | { state: 'serves'; gatewayClassName?: string }
  /** It does not: say why. */
  | { state: 'bypassed'; reason: string }
  | { state: 'unconfirmed'; reason: string };

/**
 * Whether a Service's traffic actually reaches the waypoint it names. Istio's
 * waypoint guide asks three things of it: it handles `service` (or `all`)
 * traffic, it has an address ("the named waypoint does not exist or has no
 * address" sends traffic straight to the workload), and it allows attachment
 * from the Service's namespace through a listener's `allowedRoutes`, which in
 * Gateway API defaults to the Gateway's own namespace.
 */
export function waypointUse(
  gateway: WaypointGateway,
  serviceNamespace: string,
  /** The Service's Namespace labels; null when not readable. */
  namespaceLabels: Record<string, string> | null
): WaypointUse {
  const handles = gateway.metadata.labels?.[WAYPOINT_FOR] ?? 'service';
  if (handles !== 'service' && handles !== 'all') {
    return { state: 'bypassed', reason: `it handles ${handles} traffic, not Service traffic` };
  }
  if (!gateway.jsonData?.status?.addresses?.length) {
    return { state: 'bypassed', reason: 'it has no address' };
  }
  if (!hasProgrammedAddress(gateway)) {
    return { state: 'unconfirmed', reason: 'its address is not confirmed as programmed' };
  }
  // istiod reads allowedRoutes from the HBONE listener (port 15008) only, and
  // without one treats the waypoint as Same (pilot/pkg/serviceregistry/kube/
  // controller/ambient/waypoints.go, makeAllowedRoutes).
  const hbone = (gateway.jsonData?.spec?.listeners ?? []).find(
    l => l.protocol === 'HBONE' || l.port === 15008
  );
  const namespaces = hbone?.allowedRoutes?.namespaces;
  let allowed: boolean | undefined;
  switch (namespaces?.from ?? 'Same') {
    case 'All':
      allowed = true;
      break;
    case 'Same':
      allowed = gateway.metadata.namespace === serviceNamespace;
      break;
    case 'Selector': {
      const selector = namespaces?.selector;
      allowed =
        selector?.matchExpressions?.length || namespaceLabels === null
          ? undefined
          : Object.entries(selector?.matchLabels ?? {}).every(
              ([key, value]) => namespaceLabels[key] === value
            );
      break;
    }
    default:
      allowed = undefined;
  }
  if (allowed) {
    return { state: 'serves', gatewayClassName: gateway.jsonData?.spec?.gatewayClassName };
  }
  if (allowed === undefined) {
    return {
      state: 'unconfirmed',
      reason: `whether it allows Services from namespace ${serviceNamespace} is not known`,
    };
  }
  return {
    state: 'bypassed',
    reason: `its allowedRoutes do not admit namespace ${serviceNamespace}`,
  };
}
