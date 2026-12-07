/**
 * Which AuthorizationPolicies are attached to a waypoint, through a targetRef
 * naming its Gateway or its GatewayClass. A waypoint also enforces policies
 * that target the Services it handles; those are listed per Service.
 *
 * Kept free of Headlamp and React imports so it can be tested without a
 * cluster; Waypoints.tsx and the Service page (servicePolicies.ts) share the
 * matching, so the two views agree. It follows `ShouldAttachPolicy` in
 * istio/istio pilot/pkg/model/policyattachment.go:
 *  - a Gateway ref attaches to the waypoint of that name, and only from the
 *    waypoint's own namespace;
 *  - a GatewayClass ref attaches to every waypoint of the class, and only from
 *    the mesh root namespace. istiod checks the class name `istio-waypoint`,
 *    the class of every waypoint the plugin lists; it ignores the ref's
 *    namespace, which the CRD keeps empty.
 */
import { WAYPOINT_GATEWAY_CLASS } from './labels';
import { MeshRoot } from './policyScope';

export const GATEWAY_API_GROUP = 'gateway.networking.k8s.io';

export interface TargetRefLike {
  group?: string;
  kind?: string;
  name?: string;
  namespace?: string;
}

export interface WaypointTarget {
  name: string;
  namespace: string;
  gatewayClassName?: string;
  cluster?: string;
}

/** How a targetRef names a waypoint; the GatewayClass case still needs the root check. */
export type WaypointRefMatch = 'gateway' | 'gateway-class';

/**
 * Whether one targetRef of a policy in `policyNamespace` names `waypoint`. A
 * GatewayClass match says nothing yet about the policy's namespace: it attaches
 * only from the mesh root, which the caller knows or does not.
 */
export function waypointRefMatch(
  ref: TargetRefLike,
  policyNamespace: string | undefined,
  waypoint: Omit<WaypointTarget, 'cluster'>
): WaypointRefMatch | undefined {
  if (ref.kind === 'Gateway') {
    return ref.name === waypoint.name &&
      policyNamespace === waypoint.namespace &&
      (!ref.namespace || ref.namespace === waypoint.namespace) &&
      (ref.group === undefined || ref.group === GATEWAY_API_GROUP)
      ? 'gateway'
      : undefined;
  }
  if (ref.kind === 'GatewayClass') {
    // istiod compares the ref with the waypoint class name, not with the
    // Gateway's own class, and only for a proxy it runs as a waypoint.
    return waypoint.gatewayClassName === WAYPOINT_GATEWAY_CLASS &&
      ref.name === WAYPOINT_GATEWAY_CLASS &&
      ref.group === GATEWAY_API_GROUP
      ? 'gateway-class'
      : undefined;
  }
  return undefined;
}

export interface PolicyWithRefs {
  metadata: { namespace?: string };
  targetRefs: TargetRefLike[];
  cluster?: string;
}

export interface WaypointPolicies<P> {
  /** Policies attached to the waypoint, each once, and whether one came through its class. */
  attached: Array<{ policy: P; viaClass: boolean }>;
  /**
   * Policies on the waypoint's class whose namespace may or may not be the mesh
   * root, because the root is not known.
   */
  unconfirmed: P[];
}

/**
 * The policies attached to `waypoint`. Policies from another cluster configure
 * another mesh and are left out. A policy that names the waypoint both
 * directly and through its class is listed once, as a direct attachment.
 */
export function policiesForWaypoint<P extends PolicyWithRefs>(
  policies: P[],
  waypoint: WaypointTarget,
  root: MeshRoot
): WaypointPolicies<P> {
  const result: WaypointPolicies<P> = { attached: [], unconfirmed: [] };
  policies.forEach(policy => {
    if (policy.cluster && waypoint.cluster && policy.cluster !== waypoint.cluster) return;
    const matches = policy.targetRefs.map(ref =>
      waypointRefMatch(ref, policy.metadata.namespace, waypoint)
    );
    if (matches.includes('gateway')) {
      result.attached.push({ policy, viaClass: false });
    } else if (matches.includes('gateway-class')) {
      if (root.state !== 'known') result.unconfirmed.push(policy);
      else if (policy.metadata.namespace === root.namespace) {
        result.attached.push({ policy, viaClass: true });
      }
    }
  });
  return result;
}

/** What, besides the mesh config, decides whether the mesh root can be trusted. */
export interface RootContext {
  /** Clusters selected: the mesh config is read for one control plane. */
  clusters: number;
  /**
   * Cluster settings limit the namespaces listed and no running istiod is
   * among them, so the control-plane namespace, and the root it falls back
   * to, may be a guess.
   */
  discoveryLimited: boolean;
}

/**
 * The mesh root to check GatewayClass policies against. With several clusters
 * selected it is not each cluster's own root, and with discovery limited it
 * may be `istio-system` only by default; either way it counts as unknown.
 */
export function waypointRoot(configRoot: MeshRoot, context: RootContext): MeshRoot {
  return context.clusters > 1 || context.discoveryLimited ? { state: 'unknown' } : configRoot;
}

/** Why the mesh root is not known, to finish "…the mesh root namespace, which …". */
export function rootUnknownReason(configRoot: MeshRoot, context: RootContext): string {
  if (context.clusters > 1) return 'is not read per cluster while several clusters are selected';
  if (context.discoveryLimited) {
    return 'cannot be confirmed: cluster settings limit the namespaces listed, and no running istiod is among them';
  }
  return configRoot.state === 'loading' ? 'is still being read' : 'could not be confirmed';
}

export interface ListedNamespace {
  name: string;
  cluster?: string;
}

/**
 * Whether the policy list can hold every policy attached to `waypoint`. When
 * cluster settings limit the namespaces Headlamp lists (`listed` is then the
 * namespaces it shows, or null if that list is not complete), a policy in
 * another namespace is never read, so the list reaches the waypoint only if
 * its own namespace and the known mesh root are both listed.
 */
export function policyListReaches(
  waypoint: { namespace: string; cluster?: string },
  root: MeshRoot,
  scope: { listed: ListedNamespace[] | null } | null
): boolean {
  if (!scope) return true;
  const { listed } = scope;
  if (!listed || root.state !== 'known') return false;
  const has = (name: string) =>
    listed.some(
      n => n.name === name && (!n.cluster || !waypoint.cluster || n.cluster === waypoint.cluster)
    );
  return has(waypoint.namespace) && has(root.namespace);
}
