import { AuthorizationRule } from '../resources/types';
import {
  trustDomainConditionPaths,
  TrustDomainSupport,
  trustDomainSupport,
  ztunnelRules,
} from './analyze';
import { istiodVersions, IstiodWhere } from './controlPlaneParse';
import { InjectorState } from './injectionParse';
import { AMBIENT_REDIRECTION, WAYPOINT_FOR, WAYPOINT_INBOUND_BINDING } from './labels';
import {
  istioInfraRole,
  namespaceMeshState,
  podMeshState,
  proxyContainer,
  resolveWaypoint,
} from './mesh';
import { rootUnconfirmedWhy } from './meshConfigParse';

/**
 * Whether an AuthorizationPolicy's L7 rules are actually enforced.
 *
 * Two rules from Istio drive everything here, and getting either wrong makes
 * this check worse than useless, because it reassures rather than warns:
 *
 *  1. A waypoint only enforces a policy **attached by targetRef**. A policy
 *     that uses a workload selector, or neither selector nor targetRef, is
 *     enforced by ztunnel no matter which waypoint the namespace points at.
 *
 *  2. ztunnel cannot evaluate L7, and what it does instead depends on the
 *     action. In an ALLOW policy a rule with HTTP attributes never matches,
 *     so the traffic it would allow is denied. In a DENY policy the HTTP
 *     attributes are dropped: a rule left with no L4 part blocks nothing, and
 *     one that keeps an L4 part blocks more than written. AUDIT and CUSTOM
 *     never reach ztunnel at all.
 *
 * And ztunnel only matters where workloads are in ambient mode. A policy in a
 * sidecar namespace is enforced by the sidecars, which handle L7, whatever
 * else the cluster runs.
 *
 * @see https://istio.io/latest/docs/ambient/usage/l4-policy/
 * @see istio/istio pilot/pkg/serviceregistry/ambient/authorization.go
 */
export type L7Coverage =
  /**
   * `istio.io/dry-run` is on. Sidecars and waypoints only log what it would
   * decide; in ambient mode it depends on settings and versions this page
   * cannot read, so no effect is claimed.
   */
  | { state: 'dry-run'; requirements: string[] }
  /** Not enough was readable to judge: still loading, or RBAC hid something. */
  | { state: 'unknown'; requirements: string[]; reason: string }
  /** No L7 requirements and no targetRef; classifies the policy as L4-only. */
  | { state: 'l4'; requirements: [] }
  /** The selected workloads run sidecars, which enforce L7 themselves. */
  | {
      state: 'sidecar';
      requirements: string[];
      /**
       * Set when the namespace also carries the ambient label: its pods
       * without a sidecar (created before injection was on, or opted out)
       * may be in ambient mode, where ztunnel enforces the policy instead.
       * Read from labels, so whether any such pod exists is not known.
       */
      ambientPods?: boolean;
      /** ztunnel could not be read, so whether those pods are captured is open. */
      ambientUnconfirmed?: boolean;
      /** The injector webhooks could not be read to confirm the sidecars. */
      injectorUnverified?: boolean;
      /**
       * The injector that selects the namespace calls an istiod scaled to
       * zero: new pods are rejected or start without a sidecar, and the
       * sidecars connected to it get no configuration updates, this policy
       * included.
       */
      injectorStopped?: boolean;
      /**
       * With `injectorStopped`, which new pods that holds for, as a clause:
       * the injector's object selector may leave others to one that runs.
       */
      injectorEffect?: string;
      /**
       * Whether an istiod runs behind the injector that selects the
       * namespace could not be read, so it may be one that stopped.
       */
      injectorUnchecked?: boolean;
      /** The policy's action, which decides what happens to those ambient pods. */
      action?: string;
      /**
       * The policy is in the mesh root namespace, so it reaches matching
       * workloads in every namespace; the root's own labels say nothing.
       */
      scope?: 'mesh';
    }
  /** The targets attach to programmed, addressed waypoint or gateway proxies. */
  | { state: 'covered'; requirements: string[]; via: string[]; through: 'waypoint' | 'gateway' }
  /**
   * A root-namespace selector, judged from the Pods it matches now: Envoy
   * (sidecars and gateways) enforces L7 itself, ztunnel decides for ambient
   * Pods, and the rest are not reached. Both counts can be zero, when every
   * matching Pod is outside the mesh or a proxy that ignores selectors.
   */
  | {
      state: 'selected';
      requirements: string[];
      envoyPods: number;
      ambientPods: number;
      /** Matching Pods outside the mesh. */
      outsidePods: number;
      /** Waypoints and ztunnel ignore selector policies; istiod and CNI are not proxies. */
      skippedPods: number;
      ambientCoverage?: L7Coverage;
    }
  /** A targetRef names something that does not exist, so nothing enforces it. */
  | { state: 'dangling'; requirements: string[]; missing: string[]; targetKind: string }
  /**
   * ztunnel enforces this ALLOW policy, and its rules with L7 attributes never
   * match there. What they would allow is denied unless another rule, or
   * another ALLOW policy on the same workloads, allows it.
   */
  | {
      state: 'ztunnel-denies';
      requirements: string[];
      reason: string;
      /** No rule can match at ztunnel, so this policy allows nothing there. */
      allRules: boolean;
      /** A mesh-wide policy: this applies to ambient workloads only. */
      scope?: 'mesh';
    }
  /**
   * ztunnel enforces this DENY policy without its L7 attributes. Two effects
   * are certain: `none` blocks nothing, and `all` blocks everything, as
   * written, because a rule with no conditions matches every request. The
   * others describe rules, not traffic, since another rule of the policy may
   * already cover what one loses or gains: `broader` has a rule that matches
   * more than written, `partial` one that matches less, `mixed` both.
   */
  | {
      state: 'ztunnel-deny-gaps';
      requirements: string[];
      reason: string;
      effect: 'none' | 'all' | 'broader' | 'partial' | 'mixed';
      /** Rules with no conditions, which match every request. */
      matchAll?: number[];
      /** Rules with an entry that lost its L7 part and matches more. */
      broader: number[];
      /** Rules that keep matching but lost an entry that had only L7 attributes. */
      dropped: number[];
      /** Rules with L7 attributes that cannot match at all. */
      skipped: number[];
      scope?: 'mesh';
    }
  /** AUDIT or CUSTOM: istiod never gives the policy to ztunnel. */
  | {
      state: 'ztunnel-unsupported';
      requirements: string[];
      reason: string;
      action: string;
      scope?: 'mesh';
    }
  /**
   * Attached by targetRef to Services that route through no waypoint, so the
   * policy binds to nothing and no proxy applies it. Unlike the ztunnel case
   * the traffic is not denied, it is simply unpoliced.
   */
  | {
      state: 'unenforced';
      requirements: string[];
      /** Targeted Services whose traffic does not pass through a suitable waypoint. */
      services: string[];
      /** Waypoints that only handle workload traffic, when relevant. */
      incompatibleWaypoints?: string[];
      /** Waypoints whose `allowedRoutes` do not admit the policy's namespace, when relevant. */
      refusingWaypoints?: string[];
    };

export interface L7Subject {
  metadata: { namespace?: string; annotations?: Record<string, string> };
  /** Headlamp's cluster for the object, set when several are selected. */
  cluster?: string;
  l7Requirements: string[];
  targetRefs: Array<{ group?: string; kind?: string; name?: string; namespace?: string }>;
  /** `targetRef`, `selector` or `namespace`, as Istio resolves attachment. */
  attachmentKind: 'targetRef' | 'selector' | 'namespace';
  selectorLabels?: Record<string, string>;
  /** The action (ALLOW when unset) and rules decide what ztunnel makes of L7. */
  spec?: { action?: string; rules?: AuthorizationRule[] };
}

/**
 * What the hook reads from the cluster. Split out so the decision itself is a
 * pure function: this is the logic that decides whether the UI tells someone
 * their security policy is in force, and it has to be testable against the
 * failure and mixed cases, not only the happy path.
 */
export interface L7Inputs {
  ambientEnabled: boolean;
  /**
   * Whether the mesh could not be read rather than read as non-ambient. False
   * here means sidecars enforce the policy, which is the opposite of not
   * knowing, so the two cannot share a flag.
   */
  ambientUnknown?: boolean;
  /** Why ztunnel could not be confirmed, as clauses for the reason. */
  ambientUnknownReasons?: string[];
  loading: boolean;
  waypoints: Array<{
    cluster?: string;
    metadata: {
      name: string;
      namespace?: string;
      uid?: string;
      generation?: number;
      labels?: Record<string, string>;
      annotations?: Record<string, string>;
    };
    jsonData?: {
      spec?: { gatewayClassName?: string; listeners?: GatewayListener[] };
      status?: GatewayStatus;
    };
  }>;
  /**
   * The GatewayClasses, whose labels and annotations may set the traffic a
   * waypoint handles and the listener it admits Services by; null when not
   * readable.
   */
  gatewayClasses?: Array<{ metadata: { name: string } & WaypointClass }> | null;
  gateways: Array<{
    cluster?: string;
    metadata: { name: string; namespace?: string; uid?: string; generation?: number };
    jsonData?: { status?: GatewayStatus };
  }>;
  /** Gateway API resources were not readable. */
  gatewayUnknown?: boolean;
  /** Gateway API resources are still loading. */
  gatewayLoading?: boolean;
  /**
   * Whether Headlamp lists a namespace in the policy's cluster; one its
   * cluster settings leave out holds Gateways that were never read. Every
   * namespace when unset.
   */
  namespaceListed?: (namespace: string) => boolean;
  /** null means not readable: still loading, or RBAC refused it. */
  namespaces: Array<{
    metadata: { name: string; labels?: Record<string, string> };
    cluster?: string;
  }> | null;
  /** The policy cluster's Pods matching a root-namespace selector. */
  pods?: Array<{
    metadata: {
      namespace?: string;
      labels?: Record<string, string>;
      annotations?: Record<string, string>;
    };
    cluster?: string;
    jsonData?: { spec?: { containers?: Array<{ name?: string }>; hostNetwork?: boolean } };
  }> | null;
  /** The Pod list answered in full for the policy's cluster. */
  podsComplete?: boolean;
  services: Array<{
    metadata: { name: string; namespace?: string; labels?: Record<string, string> };
  }> | null;
  /** Decides whether a namespace's sidecar labels actually inject. */
  injectors?: InjectorState | null;
  /** The mesh root namespace; a policy there applies across the mesh. */
  rootNamespace?: string;
  /**
   * False when the mesh config could not be read, so `rootNamespace` is
   * Istio's default and the real root may be elsewhere.
   * Unset means confirmed, for callers that know the root.
   */
  rootVerified?: boolean;
  /** How far the namespace istiod runs in is known (`istiodWhere`); unset counts as `known`. */
  istiodWhere?: IstiodWhere;
  /**
   * Which proxies the cluster's istiod hands trust domains to
   * ({@link trustDomainSupport}). Unset counts as `unknown`.
   */
  trustDomainSupport?: TrustDomainSupport;
}

interface GatewayStatus {
  addresses?: unknown[];
  conditions?: Array<{ type?: string; status?: string; observedGeneration?: number }>;
}

/** A Gateway listener, as far as waypoint attachment reads it. */
export interface GatewayListener {
  port?: number;
  protocol?: string;
  allowedRoutes?: {
    namespaces?: {
      from?: string;
      selector?: { matchLabels?: Record<string, string>; matchExpressions?: unknown[] };
    };
  };
}

/** What of a waypoint's GatewayClass decides how istiod treats it. */
export interface WaypointClass {
  annotations?: Record<string, string>;
  labels?: Record<string, string>;
}

/**
 * A waypoint's GatewayClass: empty where it has none, as istiod then reads
 * the Gateway alone; null where the classes were not read.
 */
export function waypointClassOf(
  waypoint: { jsonData?: { spec?: { gatewayClassName?: string } } },
  classes: Array<{ metadata: { name: string } & WaypointClass }> | null | undefined
): WaypointClass | null {
  if (!classes) return null;
  const name = waypoint.jsonData?.spec?.gatewayClassName;
  const found = classes.find(c => c.metadata.name === name)?.metadata;
  return found ? { annotations: found.annotations, labels: found.labels } : {};
}

/**
 * The traffic a waypoint handles: the Gateway's `istio.io/waypoint-for`, else
 * its class's, else `service` (gatewayToWaypointTransform). Undefined where
 * the Gateway sets none and its class was not read.
 */
export function waypointHandles(
  waypoint: { metadata: { labels?: Record<string, string> } },
  waypointClass: WaypointClass | null
): string | undefined {
  const own = waypoint.metadata.labels?.[WAYPOINT_FOR];
  if (own !== undefined) return own;
  if (waypointClass === null) return undefined;
  return waypointClass.labels?.[WAYPOINT_FOR] ?? 'service';
}

/** The inbound binding an annotation asks for, null for none or a value istiod rejects (makeInboundBinding). */
function inboundBinding(value: string | undefined): { port: number; proxy: boolean } | null {
  if (value === undefined) return null;
  const parts = value.split('/');
  if (parts.length > 2 || (parts[0] !== 'NONE' && parts[0] !== 'PROXY')) return null;
  const port = parts.length === 2 ? Number.parseInt(parts[1], 10) : 0;
  return { port: Number.isFinite(port) && port > 0 ? port : 0, proxy: parts[0] === 'PROXY' };
}

/**
 * The listener istiod reads `allowedRoutes` from: the one an inbound binding
 * names by port, or the `istio.io/PROXY` one for a PROXY binding with no
 * port, else the HBONE listener on 15008 (findBoundListener, makeAllowedRoutes).
 */
function admittingListener(
  listeners: GatewayListener[],
  binding: { port: number; proxy: boolean } | null
): GatewayListener | undefined {
  const bound = !binding
    ? undefined
    : binding.port
    ? listeners.find(l => l.port === binding.port)
    : binding.proxy
    ? listeners.find(l => l.protocol === 'istio.io/PROXY')
    : undefined;
  return bound ?? listeners.find(l => l.protocol === 'HBONE' && l.port === 15008);
}

/** Whether a listener's `allowedRoutes` admit `serviceNamespace`: `Same` without them (makeWaypointSelector). */
function listenerAdmits(
  listener: GatewayListener | undefined,
  waypointNamespace: string | undefined,
  serviceNamespace: string,
  namespaceLabels: Record<string, string> | null
): boolean | undefined {
  const namespaces = listener?.allowedRoutes?.namespaces;
  switch (namespaces?.from ?? 'Same') {
    case 'All':
      return true;
    case 'Same':
      return waypointNamespace === serviceNamespace;
    case 'Selector': {
      // LabelSelectorAsSelector: no selector admits nothing, an empty one all.
      const selector = namespaces?.selector;
      if (!selector) return false;
      if (selector.matchExpressions?.length || namespaceLabels === null) return undefined;
      return Object.entries(selector.matchLabels ?? {}).every(
        ([key, value]) => namespaceLabels[key] === value
      );
    }
    default:
      return undefined;
  }
}

/**
 * Whether a waypoint admits Services from `serviceNamespace`, as istiod
 * decides it (pilot/pkg/serviceregistry/ambient/waypoints.go): from the
 * listener the inbound binding on the Gateway, else on its GatewayClass,
 * picks. Where the class was not read and the Gateway names no binding, any
 * of its listeners may be the one, so the answer holds only where they all
 * agree. Undefined where that cannot be told.
 */
export function waypointAdmits(
  waypoint: {
    metadata: { namespace?: string; annotations?: Record<string, string> };
    jsonData?: { spec?: { listeners?: GatewayListener[] } };
  },
  serviceNamespace: string,
  /** The Service's Namespace labels; null when not readable. */
  namespaceLabels: Record<string, string> | null,
  /** Its GatewayClass (`waypointClassOf`); null when not read. */
  waypointClass: WaypointClass | null
): boolean | undefined {
  const listeners = waypoint.jsonData?.spec?.listeners ?? [];
  const own = waypoint.metadata.annotations?.[WAYPOINT_INBOUND_BINDING];
  const candidates =
    own !== undefined
      ? [admittingListener(listeners, inboundBinding(own))]
      : waypointClass === null
      ? [admittingListener(listeners, null), ...listeners]
      : [
          admittingListener(
            listeners,
            inboundBinding(waypointClass.annotations?.[WAYPOINT_INBOUND_BINDING])
          ),
        ];
  const answers = new Set(
    candidates.map(l =>
      listenerAdmits(l, waypoint.metadata.namespace, serviceNamespace, namespaceLabels)
    )
  );
  return answers.size === 1 ? [...answers][0] : undefined;
}

/**
 * A Programmed condition only confirms the current Gateway when its
 * observedGeneration matches metadata.generation. Gateway API recommends this
 * check to avoid relying on stale status; see:
 * https://gateway-api.sigs.k8s.io/docs/concepts/troubleshooting/
 * https://gateway-api.sigs.k8s.io/guides/implementers-guide/
 *
 * Be conservative when either generation is unavailable: the condition may
 * describe an older spec, so the caller must treat programming as unknown.
 */
export function hasProgrammedAddress(gateway: {
  metadata?: { generation?: number };
  jsonData?: { status?: GatewayStatus };
}): boolean {
  const status = gateway.jsonData?.status;
  const generation = gateway.metadata?.generation;
  const programmed = status?.conditions?.find(c => c.type === 'Programmed');

  return (
    Boolean(status?.addresses?.length) &&
    Number.isSafeInteger(generation) &&
    Number.isSafeInteger(programmed?.observedGeneration) &&
    programmed?.observedGeneration === generation &&
    programmed?.status === 'True'
  );
}

/**
 * A selector or namespace-wide policy. Only a targetRef puts a policy on a
 * waypoint, so this one is enforced where its workloads' traffic is: by their
 * sidecars, or by ztunnel when they are in ambient mode. Which of the two is
 * read from the policy's namespace, not from whether the cluster runs ztunnel
 * somewhere.
 */
function selectorCoverage(
  policy: L7Subject,
  inputs: L7Inputs,
  requirements: string[],
  action: string
): L7Coverage {
  const policyNs = policy.metadata.namespace;
  // Judged from the namespace's labels: a pod can still opt out on its own.
  const reason =
    (policy.attachmentKind === 'selector'
      ? 'the policy uses a workload selector, which attaches it to ztunnel rather than a waypoint'
      : 'the policy has neither selector nor targetRef, so it applies through ztunnel') +
    (inputs.rootNamespace && policyNs === inputs.rootNamespace
      ? ''
      : `, and namespace ${policyNs} is labelled for ambient mode`);
  const unconfirmed = () => ambientUnconfirmed(inputs, requirements);

  // A policy in the root namespace reaches every namespace, its selector
  // included. With the root unconfirmed, this namespace may be the root and
  // the policy mesh-wide, so neither data plane can be named.
  // Without ztunnel every workload enforces it in its sidecar, root or not.
  if (
    inputs.rootVerified === false &&
    (policyNs === inputs.rootNamespace || inputs.ambientEnabled || inputs.ambientUnknown)
  ) {
    return {
      state: 'unknown',
      requirements,
      reason: `the mesh root namespace is not confirmed (${rootUnconfirmedWhy(
        inputs.istiodWhere ?? 'known'
      )}), so whether this policy applies mesh-wide is unknown`,
    };
  }

  // The root namespace's policies reach every namespace: sidecar workloads
  // enforce them themselves, and ztunnel does for ambient ones.
  if (inputs.rootNamespace && policyNs === inputs.rootNamespace) {
    if (policy.attachmentKind === 'selector') {
      return rootSelectorCoverage(policy, inputs, requirements, action, reason);
    }
    if (inputs.ambientUnknown) return unconfirmed();
    if (!inputs.ambientEnabled) return { state: 'sidecar', requirements, scope: 'mesh' };
    return ztunnelVerdict(policy, requirements, action, reason, 'mesh', support(inputs));
  }

  // With several clusters selected the same name can exist in each, and only
  // the policy's own cluster says which data plane applies.
  const ns =
    inputs.namespaces === null
      ? null
      : inputs.namespaces.find(
          n =>
            n.metadata.name === policyNs &&
            (!policy.cluster || !n.cluster || n.cluster === policy.cluster)
        ) ?? null;
  const dataPlane = namespaceMeshState(ns as any, inputs.injectors);
  switch (dataPlane.mode) {
    case 'sidecar': {
      // Pods without a sidecar are only in ambient if ztunnel runs; when it
      // could not be read, that stays open rather than being dropped.
      const ambientPossible =
        dataPlane.ambientIgnored && (inputs.ambientEnabled || inputs.ambientUnknown);
      return {
        state: 'sidecar',
        requirements,
        action,
        ...(ambientPossible ? { ambientPods: true } : {}),
        ...(ambientPossible && inputs.ambientUnknown ? { ambientUnconfirmed: true } : {}),
        ...(dataPlane.injectorUnverified ? { injectorUnverified: true } : {}),
        ...(dataPlane.injectorStopped
          ? { injectorStopped: true, injectorEffect: dataPlane.injectorEffect }
          : {}),
        ...(dataPlane.injectorUnchecked ? { injectorUnchecked: true } : {}),
      };
    }
    case 'ambient':
      if (inputs.ambientUnknown) return unconfirmed();
      if (!inputs.ambientEnabled) {
        return {
          state: 'unknown',
          requirements,
          reason: `namespace ${policyNs} is labelled for ambient mode, but no ztunnel was found`,
        };
      }
      return ztunnelVerdict(policy, requirements, action, reason, undefined, support(inputs));
    case 'unknown':
      return {
        state: 'unknown',
        requirements,
        reason: `namespace ${policyNs} could not be read, so it is unknown whether sidecars or ztunnel enforce it`,
      };
    default:
      return {
        state: 'unknown',
        requirements,
        reason: `namespace ${policyNs} is not in the mesh (${dataPlane.reason}), so only workloads that join it on their own are covered`,
      };
  }
}

/** A root selector crosses namespaces, so the root namespace's labels cannot classify it. */
function rootSelectorCoverage(
  policy: L7Subject,
  inputs: L7Inputs,
  requirements: string[],
  action: string,
  reason: string
): L7Coverage {
  if (!inputs.pods || !inputs.podsComplete || !inputs.namespaces) {
    return {
      state: 'unknown',
      requirements,
      reason: 'the Pod or Namespace list needed to resolve this mesh-wide selector is not readable',
    };
  }
  const labels = Object.entries(policy.selectorLabels ?? {});
  const selected = inputs.pods.filter(
    pod =>
      (!policy.cluster || !pod.cluster || pod.cluster === policy.cluster) &&
      labels.every(([key, value]) => pod.metadata.labels?.[key] === value)
  );
  if (selected.length === 0) {
    return {
      state: 'unknown',
      requirements,
      reason:
        'no currently visible Pod matches this mesh-wide selector; future workloads may match',
    };
  }
  let envoyPods = 0;
  let ambientPods = 0;
  let outsidePods = 0;
  let skippedPods = 0;
  let unclassified = 0;
  let unenrolled = 0;
  for (const pod of selected) {
    const role = istioInfraRole(pod as any);
    if (role === 'waypoint proxy' || role === 'Istio ztunnel') {
      // Waypoints take targetRef policies only, and ztunnel is not a workload.
      skippedPods++;
      continue;
    }
    if (role) {
      // Gateways run Envoy and honour selectors; istiod and CNI are no proxy.
      if (proxyContainer(pod as any)) envoyPods++;
      else skippedPods++;
      continue;
    }
    const namespace = inputs.namespaces.find(
      ns =>
        ns.metadata.name === pod.metadata.namespace &&
        (!policy.cluster || !ns.cluster || ns.cluster === policy.cluster)
    );
    const state = podMeshState(pod as any, namespace as any, inputs.injectors);
    if (state.mode === 'sidecar') {
      envoyPods++;
    } else if (state.mode === 'ambient') {
      // The labels say the Pod is meant for ambient; Istio marks the ones it
      // actually enrolled, and traffic of the others bypasses ztunnel.
      if (pod.metadata.annotations?.[AMBIENT_REDIRECTION] === 'enabled') ambientPods++;
      else unenrolled++;
    } else if (state.mode === 'unknown') {
      unclassified++;
    } else {
      outsidePods++;
    }
  }
  if (unclassified || unenrolled) {
    const parts = [
      unclassified ? `${unclassified} with an unknown data plane` : '',
      unenrolled
        ? `${unenrolled} labelled for ambient but not marked enrolled by Istio (${AMBIENT_REDIRECTION})`
        : '',
    ].filter(Boolean);
    return {
      state: 'unknown',
      requirements,
      reason: `of the matching Pods, ${parts.join(
        ' and '
      )}; ${envoyPods} use Envoy and ${ambientPods} are in ambient`,
    };
  }
  const counts = { envoyPods, ambientPods, outsidePods, skippedPods };
  if (!ambientPods) return { state: 'selected', requirements, ...counts };
  if (inputs.ambientUnknown) return ambientUnconfirmed(inputs, requirements);
  if (!inputs.ambientEnabled) {
    return {
      state: 'unknown',
      requirements,
      reason: 'matching Pods appear ambient, but no ztunnel was found',
    };
  }
  const ambientCoverage = ztunnelVerdict(
    policy,
    requirements,
    action,
    reason,
    'mesh',
    support(inputs)
  );
  if (!envoyPods && !outsidePods && !skippedPods) return ambientCoverage;
  return { state: 'selected', requirements, ...counts, ambientCoverage };
}

export const DRY_RUN_ANNOTATION = 'istio.io/dry-run';

/** istiod reads the annotation with Go's strconv.ParseBool. */
export function isDryRun(value: string | undefined): boolean {
  return ['1', 't', 'T', 'TRUE', 'true', 'True'].includes(value ?? '');
}

/** ztunnel's DaemonSet could not be read, so ambient mode is not known. */
function ambientUnconfirmed(inputs: L7Inputs, requirements: string[]): L7Coverage {
  const why = (inputs.ambientUnknownReasons ?? []).join('; ');
  return {
    state: 'unknown',
    requirements,
    reason: why
      ? `ambient mode could not be confirmed: ${why}`
      : 'ambient mode could not be confirmed',
  };
}

const support = (inputs: L7Inputs): TrustDomainSupport => inputs.trustDomainSupport ?? 'unknown';

/** What ztunnel makes of a policy, given its action and rules. */
function ztunnelVerdict(
  policy: L7Subject,
  requirements: string[],
  action: string,
  reason: string,
  scope: 'mesh' | undefined,
  support: TrustDomainSupport
): L7Coverage {
  if (action !== 'ALLOW' && action !== 'DENY') {
    return { state: 'ztunnel-unsupported', requirements, reason, action, scope };
  }
  // ztunnel reads source.trustDomain only from a patched istiod; before, it is
  // an HTTP attribute there. Without the version, either answer is a guess.
  // An istiod that reads it for no proxy drops the rule at ztunnel as an
  // unpatched one does, so the two share the rules below.
  if (support === 'unknown' && trustDomainConditionPaths(policy.spec?.rules).length > 0) {
    return {
      state: 'unknown',
      requirements,
      reason:
        'ztunnel reads source.trustDomain only with istiod 1.30.9, 1.31.5, 1.32.1 or later, and the istiod version could not be read',
    };
  }
  // An ALLOW or DENY policy with no L7 attributes never gets here: it is L4.
  const rules = ztunnelRules(
    action,
    policy.spec?.rules,
    support === 'patched' ? 'patched' : 'unpatched'
  );
  const http = rules.filter(r => r.http);
  if (action === 'ALLOW') {
    return {
      state: 'ztunnel-denies',
      requirements,
      reason,
      // Whether any rule can still match there, not just which have L7.
      allRules: !rules.some(r => r.matches),
      scope,
    };
  }
  const broader = rules.filter(r => r.broadens).map(r => r.index);
  const dropped = rules.filter(r => r.drops).map(r => r.index);
  const skipped = http.filter(r => !r.matches).map(r => r.index);
  const matchAll = rules.filter(r => r.matchesAll).map(r => r.index);
  const gaps = dropped.length + skipped.length > 0;
  return {
    state: 'ztunnel-deny-gaps',
    requirements,
    reason,
    // Only `none` and `all` are claims about traffic; whether a rule's loss or
    // gain shows in traffic depends on what the other rules already cover.
    effect: !rules.some(r => r.matches)
      ? 'none'
      : matchAll.length
      ? 'all'
      : broader.length
      ? gaps
        ? 'mixed'
        : 'broader'
      : 'partial',
    ...(matchAll.length ? { matchAll } : {}),
    broader,
    dropped,
    skipped,
    scope,
  };
}

export function resolveL7Coverage(policy: L7Subject, inputs: L7Inputs): L7Coverage {
  const {
    ambientEnabled,
    ambientUnknown,
    loading,
    gatewayUnknown,
    gatewayLoading,
    namespaces,
    services,
    namespaceListed = () => true,
  } = inputs;
  // A Gateway in another selected cluster is another mesh's, even by the same
  // name: it would hide one this cluster's settings keep from being read.
  const inPolicyCluster = (o: { cluster?: string }) =>
    !policy.cluster || !o.cluster || o.cluster === policy.cluster;
  const waypoints = inputs.waypoints.filter(inPolicyCluster);
  const gateways = inputs.gateways.filter(inPolicyCluster);

  // Unless istiod is known to be patched, source.trustDomain may be an HTTP
  // attribute for ztunnel, so it counts as one: from 1.30.2 sidecars and
  // waypoints read it. Before that no proxy does, so a waypoint would not help
  // and it is no L7 requirement; the trust domain warning says what happens.
  const requirements =
    support(inputs) === 'patched' || support(inputs) === 'ignored'
      ? policy.l7Requirements
      : [...policy.l7Requirements, ...trustDomainConditionPaths(policy.spec?.rules)];
  // A Gateway in a namespace the settings leave out was never read, so not
  // finding it says nothing about whether it exists.
  // A target missing from a listed namespace is dangling for certain, so it
  // is reported before any the settings may hide.
  const missingTargets = (refs: string[], targetKind: string): L7Coverage => {
    const listed = refs.filter(ref => namespaceListed(ref.split('/')[0]));
    if (listed.length > 0) return { state: 'dangling', requirements, missing: listed, targetKind };
    const namespaces = new Set(refs.map(ref => ref.split('/')[0])).size;
    return {
      state: 'unknown',
      requirements,
      reason: `${refs.join(', ')} ${refs.length === 1 ? 'is' : 'are'} in ${
        namespaces === 1 ? 'a namespace' : 'namespaces'
      } that cluster settings leave out`,
    };
  };
  // Sidecars and waypoints only log a dry-run policy's decision. ztunnel does
  // not get it unless a feature flag is on, and before 1.29 a ztunnel that
  // does get it may enforce it; neither is readable here, so say only that the
  // annotation is set rather than claim an effect.
  if (isDryRun(policy.metadata.annotations?.[DRY_RUN_ANNOTATION])) {
    return { state: 'dry-run', requirements };
  }
  const action = policy.spec?.action ?? 'ALLOW';
  // L4 attributes do not make a targetRef policy a ztunnel policy. It still
  // needs the Service or Gateway named by the targetRef to bind to a proxy.
  // And AUDIT or CUSTOM is not L4 for ztunnel at all: it never gets them.
  if (
    requirements.length === 0 &&
    policy.attachmentKind !== 'targetRef' &&
    (action === 'ALLOW' || action === 'DENY')
  ) {
    return { state: 'l4', requirements: [] };
  }

  // Saying "enforced" or "denied" on half-loaded data is the one answer that
  // is never recoverable by looking again, so refuse to answer instead.
  // Whether an istiod runs behind an injector can turn a sidecar verdict
  // into a warning, so that check waits too.
  if (loading || inputs.injectors?.injectors.some(injector => injector.serving === 'pending')) {
    return { state: 'unknown', requirements, reason: 'still reading the mesh state' };
  }

  if (policy.attachmentKind !== 'targetRef') {
    return selectorCoverage(policy, inputs, requirements, action);
  }

  const policyNs = policy.metadata.namespace;

  const targets = policy.targetRefs;

  // GatewayClass and ServiceEntry attachments are valid Istio API, but this
  // decision does not read those resources. Mixed kinds also need separate
  // attachment checks; neither case can be called covered from one kind alone.
  const kinds = [...new Set(targets.map(t => t.kind ?? 'Service'))];
  if (
    kinds.length !== 1 ||
    !['Gateway', 'Service'].includes(kinds[0]) ||
    targets.some(
      t =>
        !t.name ||
        // istiod treats an empty ref namespace as unset (policyattachment.go).
        (!!t.namespace && t.namespace !== policyNs) ||
        // istiod reads a missing group as core, which no Gateway matches.
        (t.kind === 'Gateway'
          ? t.group !== 'gateway.networking.k8s.io'
          : t.group !== undefined && !['', 'core'].includes(t.group))
    )
  ) {
    return {
      state: 'unknown',
      requirements,
      reason: 'the targetRefs include mixed, unsupported, or invalid resource references',
    };
  }

  // Checked after the references themselves, so an invalid targetRef is
  // reported as such even on a cluster where Gateways cannot be listed.
  if (gatewayLoading || gatewayUnknown) {
    return {
      state: 'unknown',
      requirements,
      reason: 'the Gateway list needed to verify waypoint attachment is unavailable',
    };
  }

  // An unread ztunnel is not a sidecar mesh. Answering "enforced by sidecars"
  // here would reassure someone whose ambient mesh has ztunnel denying this
  // policy outright. A Gateway target is enforced by the Gateway's own proxy,
  // ztunnel or not, so its references are still checked.
  if (ambientUnknown && kinds[0] === 'Service') return ambientUnconfirmed(inputs, requirements);

  if (!ambientEnabled && kinds[0] === 'Service') {
    return {
      state: 'unknown',
      requirements,
      reason: 'a Service targetRef requires a waypoint, but ambient mode was not detected',
    };
  }

  // A targetRef pointing at a Gateway is enforced by that Gateway's proxy.
  // Both kinds count: a waypoint, and an ingress/egress gateway, which is a
  // full Envoy doing L7 in its own right.
  if (kinds[0] === 'Gateway') {
    const gatewayTargets = targets;
    const matched = gateways.filter(g =>
      gatewayTargets.some(
        t => t.name === g.metadata.name && (t.namespace || policyNs) === g.metadata.namespace
      )
    );
    const missingGateways = gatewayTargets.filter(
      t =>
        !matched.some(
          g => t.name === g.metadata.name && (t.namespace || policyNs) === g.metadata.namespace
        )
    );
    if (missingGateways.length > 0) {
      const missing = missingGateways.map(t => `${t.namespace || policyNs}/${t.name}`);
      return missingTargets(missing, 'Gateway');
    }
    if (matched.length > 0) {
      if (matched.some(g => !hasProgrammedAddress(g))) {
        return {
          state: 'unknown',
          requirements,
          reason: 'a targeted Gateway has no confirmed programmed address',
        };
      }
      const allWaypoints = matched.every(g =>
        waypoints.some(w => w.metadata.uid === g.metadata.uid)
      );
      return {
        state: 'covered',
        requirements,
        via: matched.map(g => g.metadata.name),
        through: allWaypoints ? 'waypoint' : 'gateway',
      };
    }
  }

  // From here the targetRef names Services, and answering needs both the
  // Services and the namespace that supplies the default waypoint.
  if (namespaces === null || services === null) {
    return {
      state: 'unknown',
      requirements,
      reason: 'the Services or Namespaces this policy targets could not be read',
    };
  }

  const ns = namespaces.find(n => n.metadata.name === policyNs && inPolicyCluster(n)) ?? null;

  // Namespace matters as much as name: the Service list is scoped to the
  // policy's own namespace, so matching on name alone let a targetRef pointing
  // at another namespace bind to the local Service of that name.
  const serviceTargets = targets.filter(t => (t.kind ?? 'Service') === 'Service');
  const targetedServices = services.filter(svc =>
    serviceTargets.some(
      t => t.name === svc.metadata.name && (t.namespace || policyNs) === svc.metadata.namespace
    )
  );

  const missingServices = serviceTargets.filter(
    t =>
      !targetedServices.some(
        svc => t.name === svc.metadata.name && (t.namespace || policyNs) === svc.metadata.namespace
      )
  );

  if (missingServices.length > 0) {
    return {
      state: 'dangling',
      requirements,
      missing: missingServices.map(t => `${t.namespace || policyNs}/${t.name}`),
      targetKind: 'Service',
    };
  }

  const bindings = targetedServices.map(svc => resolveWaypoint(svc as any, ns as any));

  // A use-waypoint label is a string, not a guarantee. Checking it against the
  // Gateways that exist is what separates "a waypoint handles this" from "a
  // label mentions a waypoint", and a typo produces exactly the second.
  const backing = (b: (typeof bindings)[number]) =>
    waypoints.find(
      w => w.metadata.name === b.name && w.metadata.namespace === (b.namespace ?? policyNs)
    );
  if (
    bindings.some(b => b.name && !b.disabled && backing(b) && !hasProgrammedAddress(backing(b)!))
  ) {
    return {
      state: 'unknown',
      requirements,
      reason: 'a targeted Service names a waypoint without a confirmed programmed address',
    };
  }
  const live = bindings.filter(b => b.name && !b.disabled && backing(b));

  // A waypoint labelled waypoint-for=workload (or none), on the Gateway or its
  // class, never sees traffic addressed to a Service, so istiod does not bind
  // the Service to it. The label names a real waypoint, which is what made
  // this read as covered.
  const classOf = (b: (typeof bindings)[number]) =>
    waypointClassOf(backing(b)!, inputs.gatewayClasses);
  const serviceWaypoint = (b: (typeof bindings)[number]) => {
    const handles = waypointHandles(backing(b)!, classOf(b));
    return handles === undefined ? undefined : handles === 'service' || handles === 'all';
  };
  const wrongKind = live.filter(b => serviceWaypoint(b) === false);
  // istiod binds a Service to a waypoint in another namespace only where the
  // waypoint's allowedRoutes admit it; the Services here are in policyNs.
  const admits = (b: (typeof bindings)[number]) =>
    waypointAdmits(backing(b)!, policyNs, ns?.metadata.labels ?? null, classOf(b));
  const fitting = live.filter(b => serviceWaypoint(b) === true);
  const undecided = [
    ...live.filter(b => serviceWaypoint(b) === undefined),
    ...fitting.filter(b => admits(b) === undefined),
  ];
  const refused = fitting.filter(b => admits(b) === false);
  // Only where every target is otherwise covered: a target with no fitting
  // waypoint is unenforced for certain, which an open one must not hide.
  if (
    undecided.length > 0 &&
    refused.length === 0 &&
    wrongKind.length === 0 &&
    live.length === bindings.length
  ) {
    const names = [...new Set(undecided.map(b => `${b.namespace ?? policyNs}/${b.name}`))];
    return {
      state: 'unknown',
      requirements,
      reason: `whether ${names.join(', ')} ${
        names.length === 1 ? 'allows' : 'allow'
      } Services from namespace ${policyNs} is not known${
        inputs.gatewayClasses ? '' : ', as the GatewayClasses could not be read'
      }`,
    };
  }

  if (
    live.length === bindings.length &&
    live.length > 0 &&
    wrongKind.length === 0 &&
    refused.length === 0
  ) {
    return {
      state: 'covered',
      requirements,
      via: [...new Set(live.map(b => b.name as string))],
      through: 'waypoint',
    };
  }

  const named = bindings.filter(b => b.name && !b.disabled);
  if (named.length > live.length) {
    const missing = [
      ...new Set(
        named.filter(b => !live.includes(b)).map(b => `${b.namespace ?? policyNs}/${b.name}`)
      ),
    ];
    return missingTargets(missing, 'waypoint Gateway');
  }

  // A targetRef for a Service whose traffic bypasses its waypoint is not handed
  // to ztunnel. Name every affected Service, including those pointing to a
  // workload-only waypoint, so mixed targets do not hide an unenforced policy.
  const unenrolled = targetedServices
    .filter(
      (_, i) =>
        !live.includes(bindings[i]) ||
        wrongKind.includes(bindings[i]) ||
        refused.includes(bindings[i])
    )
    .map(svc => `${svc.metadata.namespace ?? policyNs}/${svc.metadata.name}`);
  const names = (list: typeof bindings) => [
    ...new Set(list.map(b => `${b.namespace ?? policyNs}/${b.name}`)),
  ];
  return {
    state: 'unenforced',
    requirements,
    services: unenrolled,
    incompatibleWaypoints: names(wrongKind),
    ...(refused.length > 0 ? { refusingWaypoints: names(refused) } : {}),
  };
}

/**
 * Which proxies every running istiod hands trust domains to, from its image
 * tag (`istiodVersions`). A revision scaled to zero serves no proxy, and the
 * istiods in view may not be all that run where istiod's namespace is not
 * known (`istiodWhere`), so the version serving the mesh is then unknown.
 */
export function istiodTrustDomainSupport(status: {
  istiod: Array<{ jsonData?: any }> | undefined;
  controlPlaneUnknown: boolean;
  istiodWhere: IstiodWhere;
}): TrustDomainSupport {
  if (status.controlPlaneUnknown || status.istiodWhere !== 'known') return 'unknown';
  return trustDomainSupport(istiodVersions(status.istiod ?? []));
}
