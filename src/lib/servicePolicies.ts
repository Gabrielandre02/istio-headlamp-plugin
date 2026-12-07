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
import {
  GatewayListener,
  hasProgrammedAddress,
  waypointAdmits,
  WaypointClass,
  waypointHandles,
} from './l7decision';
import { waypointRefMatch } from './waypointPolicies';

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
      const kind = r.kind ?? 'Service';
      // istiod matches a Service ref from the Service's own namespace and does not
      // read the ref's namespace, which the CRD keeps empty.
      if (kind === 'Service') return r.name === svc.name && policyNs === svc.namespace;
      if (!svc.waypoint) return false;
      const match = waypointRefMatch(r, policyNs, svc.waypoint);
      return match === 'gateway' || (match === 'gateway-class' && policyNs === svc.rootNamespace);
    });
  });
}

export interface WaypointGateway {
  metadata: {
    name?: string;
    namespace?: string;
    generation?: number;
    labels?: Record<string, string>;
    annotations?: Record<string, string>;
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
  namespaceLabels: Record<string, string> | null,
  /** Its GatewayClass (`waypointClassOf`); null when not read. */
  waypointClass: WaypointClass | null
): WaypointUse {
  const unreadClass = ', as the GatewayClasses could not be read';
  const handles = waypointHandles(gateway, waypointClass);
  if (handles === undefined) {
    return { state: 'unconfirmed', reason: `the traffic it handles is not known${unreadClass}` };
  }
  if (handles !== 'service' && handles !== 'all') {
    return { state: 'bypassed', reason: `it handles ${handles} traffic, not Service traffic` };
  }
  if (!gateway.jsonData?.status?.addresses?.length) {
    return { state: 'bypassed', reason: 'it has no address' };
  }
  if (!hasProgrammedAddress(gateway)) {
    return { state: 'unconfirmed', reason: 'its address is not confirmed as programmed' };
  }
  const allowed = waypointAdmits(gateway, serviceNamespace, namespaceLabels, waypointClass);
  if (allowed) {
    return { state: 'serves', gatewayClassName: gateway.jsonData?.spec?.gatewayClassName };
  }
  if (allowed === undefined) {
    return {
      state: 'unconfirmed',
      reason: `whether it allows Services from namespace ${serviceNamespace} is not known${
        waypointClass === null ? unreadClass : ''
      }`,
    };
  }
  return {
    state: 'bypassed',
    reason: `its allowedRoutes do not admit namespace ${serviceNamespace}`,
  };
}
