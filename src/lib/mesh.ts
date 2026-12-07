import { KubeObject } from '@kinvolk/headlamp-plugin/lib/k8s/cluster';
import {
  injectionCheck,
  InjectorState,
  injectorsUnconfirmed,
  PodInjection,
  podInjection,
  RejectedPods,
  rejectedPods,
  rejectsPods,
  selectingInjectors,
} from './injectionParse';
import {
  AMBIENT_REDIRECTION,
  APP_NAME,
  DATAPLANE_MODE,
  GATEWAY_CLASS_NAME,
  GATEWAY_MANAGED,
  PART_OF,
  PROXY_CONTAINER,
  REVISION,
  SIDECAR_INJECT_ANNOTATION,
  SIDECAR_INJECTION,
  USE_WAYPOINT,
  USE_WAYPOINT_NAMESPACE,
  WAYPOINT_FOR,
  WAYPOINT_GATEWAY_CLASS,
} from './labels';

export type MeshMode = 'ambient' | 'sidecar' | 'infra' | 'out-of-mesh' | 'unknown';

export interface MeshState {
  mode: MeshMode;
  /** Short human-readable reason, shown in tooltips. */
  reason: string;
  /** Istio revision, when the namespace or workload pins one. */
  revision?: string;
  /** `2/3` when only some of a workload's pods are in this mode. */
  share?: string;
  /**
   * The labels ask for injection but no injector webhook could be read to
   * confirm one selects the namespace.
   */
  injectorUnverified?: boolean;
  /**
   * The labels ask for injection and the injector webhooks were read, but none
   * selects the namespace: the revision its label names is not installed.
   */
  injectorMissing?: boolean;
  /**
   * The labels ask for injection and an injector selects the namespace, but
   * every istiod behind it is scaled to zero. Lists those istiods,
   * `namespace/name`; `injectorEffect` says what happens to new pods.
   */
  injectorStopped?: string[];
  /**
   * With `injectorStopped`, what happens to new pods, as a clause: which ones
   * are rejected, or that they start without a sidecar.
   */
  injectorEffect?: string;
  /** With `injectorStopped`, how many injectors that select the namespace call those istiods. */
  injectorStoppedWebhooks?: number;
  /**
   * An injector selects the namespace, but whether an istiod runs behind it
   * could not be read for its cluster and namespace, so it may be one that
   * rejects new pods or leaves them without a sidecar.
   */
  injectorUnchecked?: boolean;
  /**
   * The namespace also carries `dataplane-mode=ambient`, ignored for new pods
   * because they get a sidecar. Pods without one are still in ambient.
   */
  ambientIgnored?: boolean;
}

type Labels = Record<string, string> | undefined;

function labelsOf(obj: KubeObject | undefined | null): Labels {
  return obj?.metadata?.labels as Labels;
}

function annotationsOf(obj: KubeObject | undefined | null): Labels {
  return obj?.metadata?.annotations as Labels;
}

/**
 * Mesh state of a namespace, from its labels and, when given, the sidecar
 * injector webhooks that would have to select it.
 *
 * Both data plane labels can be present. Sidecar injection does not look at
 * the ambient label, and istio-cni leaves any pod with a sidecar out of
 * ambient, so new pods get a sidecar: while injection applies, the namespace
 * reads as sidecar and the reason says the ambient label is ignored. Pods
 * without a sidecar are still captured by ztunnel; `podMeshState` says so.
 * `dataplane-mode=none` likewise only keeps pods out of ambient: with an
 * injection label as well, new pods still get a sidecar.
 */
export function namespaceMeshState(
  ns: KubeObject | undefined | null,
  injectors?: InjectorState | null
): MeshState {
  // A namespace we could not read is not a namespace without labels. Plenty of
  // accounts cannot list namespaces cluster-wide, and reporting those
  // workloads as out of the mesh is a confident answer drawn from nothing.
  if (!ns) {
    return { mode: 'unknown', reason: 'namespace not readable (still loading, or not permitted)' };
  }

  const labels = labelsOf(ns) ?? {};
  const dataplane = labels[DATAPLANE_MODE];
  const injection = labels[SIDECAR_INJECTION];
  const rev = labels[REVISION];

  // What the data plane label alone makes of the namespace, when injection
  // does not apply.
  const ambient: MeshState | undefined =
    dataplane === 'ambient'
      ? { mode: 'ambient', reason: `namespace labelled ${DATAPLANE_MODE}=ambient`, revision: rev }
      : dataplane === 'none'
      ? { mode: 'out-of-mesh', reason: `namespace labelled ${DATAPLANE_MODE}=none` }
      : undefined;

  // The revision webhooks require istio-injection to be absent, so any other
  // value, an empty one included, keeps istio.io/rev from selecting anything.
  if (injection !== undefined && injection !== 'enabled') {
    if (ambient) return ambient;
    const shown = `${SIDECAR_INJECTION}=${injection === '' ? '""' : injection}`;
    return {
      mode: 'out-of-mesh',
      reason: rev
        ? `namespace labelled ${shown}, which keeps ${REVISION}=${rev} from selecting a revision`
        : `namespace labelled ${shown}`,
    };
  }
  // `default` is a revision tag like any other, not "no revision": the
  // unrevisioned webhook and a `default` tag both select istio.io/rev=default.
  if (injection !== 'enabled' && !rev) {
    return ambient ?? { mode: 'out-of-mesh', reason: 'no Istio namespace labels' };
  }

  const reason =
    (injection === 'enabled'
      ? `namespace labelled ${SIDECAR_INJECTION}=enabled`
      : `namespace labelled ${REVISION}=${rev}`) +
    (dataplane === 'ambient'
      ? `; ${DATAPLANE_MODE}=ambient is ignored while sidecar injection applies`
      : dataplane === 'none'
      ? `; ${DATAPLANE_MODE}=none only keeps pods out of ambient`
      : '');
  // The labels only ask for injection; a webhook has to select the namespace.
  // A revision-only install with no `default` tag selects istio.io/rev=default
  // with nothing, and a revision that was removed selects nothing either.
  switch (injectionCheck(labels, ns.cluster, injectors)) {
    case 'not-selected':
      // With nothing to inject, the data plane label is the one that applies.
      if (ambient) return ambient;
      return {
        mode: 'out-of-mesh',
        reason: `${reason}, but no sidecar injector webhook selects this namespace`,
        revision: rev,
        injectorMissing: true,
      };
    case 'stopped':
    case 'skipped': {
      // Existing pods keep their sidecars, so the namespace is still sidecar.
      const selecting = selectingInjectors(labels, ns.cluster, injectors);
      const rejecting = selecting.filter(rejectsPods);
      const calling = rejecting.length ? rejecting : selecting;
      const stopped = [
        ...new Set(calling.flatMap(injector => injector.stoppedIstiods ?? [])),
      ].sort();
      const one = calling.length === 1;
      const effect = rejecting.length
        ? rejectedPodsClause(rejectedPods(rejecting), one)
        : `new pods start without a sidecar, as ${
            one ? 'its webhook ignores' : 'their webhooks ignore'
          } the failure (failurePolicy: Ignore)`;
      return {
        mode: 'sidecar',
        reason: `${reason}, but ${
          one ? 'a sidecar injector that selects it calls' : 'sidecar injectors that select it call'
        } ${stopped.join(', ')}, which ${
          stopped.length === 1 ? 'is' : 'are'
        } scaled to zero, so ${effect}`,
        revision: rev,
        injectorStopped: stopped,
        injectorEffect: effect,
        injectorStoppedWebhooks: calling.length,
        ...(dataplane === 'ambient' ? { ambientIgnored: true } : {}),
      };
    }
    case 'unverified':
      return {
        mode: 'sidecar',
        reason: `${reason} (sidecar injector not verified)`,
        revision: rev,
        injectorUnverified: true,
        ...(dataplane === 'ambient' ? { ambientIgnored: true } : {}),
      };
    default: {
      // Whether an istiod runs behind a selecting injector could not be read
      // for its cluster and namespace, so it may be one that rejects pods,
      // or the only one there is.
      const unchecked = injectorsUnconfirmed(selectingInjectors(labels, ns.cluster, injectors));
      return {
        mode: 'sidecar',
        reason: unchecked
          ? `${reason} (whether a sidecar injector's istiod runs could not be checked)`
          : reason,
        revision: rev,
        ...(unchecked ? { injectorUnchecked: true } : {}),
        ...(dataplane === 'ambient' ? { ambientIgnored: true } : {}),
      };
    }
  }
}

/**
 * The clause for the Pods stopped injectors reject: the chart's skip Pods
 * labelled `sidecar.istio.io/inject=false`, and others name the Pods by
 * their `objectSelector`. A Pod any of them is called for is rejected.
 */
function rejectedPodsClause(pods: RejectedPods, one: boolean): string {
  if (pods === 'all') return 'new pods are rejected';
  const { optOut, selectors } = pods;
  const listed = selectors.join('; ');
  if (optOut && selectors.length === 0) {
    return `new pods are rejected unless labelled ${SIDECAR_INJECT_ANNOTATION}=false`;
  }
  if (optOut) {
    return `new pods are rejected unless labelled ${SIDECAR_INJECT_ANNOTATION}=false and ${
      selectors.length === 1 ? 'not matching' : 'matching none of'
    } ${listed}`;
  }
  const whose = one ? 'its object selector' : 'their object selectors';
  return selectors.length === 1
    ? `new pods matching ${whose} (${listed}) are rejected`
    : `new pods matching any of ${whose} (${listed}) are rejected`;
}

/**
 * What a restart does to a pod without a sidecar, as a clause, where the
 * injectors' `objectSelector` or a stopped istiod decides it: the
 * webhooks read the pod's own labels, so this can differ from the
 * namespace's verdict. Undefined when a restart would inject a sidecar.
 */
function restartClause(outcome: PodInjection | undefined): string | undefined {
  switch (outcome) {
    case 'rejected':
      return "a restarted pod would be rejected while a sidecar injector's istiod is scaled to zero";
    case 'uninjected':
      return 'a restarted pod would start without a sidecar: each sidecar injector called for it ignores the failure of an istiod scaled to zero';
    case 'not-called':
      return "a restart would not add a sidecar: no sidecar injector's object selector matches this pod's labels";
    case 'unchecked':
      return "a restart may not add a sidecar, or may be rejected: whether a sidecar injector's istiod runs could not be checked";
    default:
      return undefined;
  }
}

/** The pod opts out of sidecar injection, by annotation or by label. */
function injectionOptedOut(labels: Labels, annotations: Labels): boolean {
  return (
    annotations?.[SIDECAR_INJECT_ANNOTATION] === 'false' ||
    labels?.[SIDECAR_INJECT_ANNOTATION] === 'false'
  );
}

/**
 * The injected `istio-proxy` container of a pod. Native sidecar mode
 * (ENABLE_NATIVE_SIDECARS) injects it as a restartable init container instead
 * of a regular container.
 */
export function proxyContainer(pod: KubeObject): { name?: string; image?: string } | undefined {
  const spec = (pod.jsonData as any)?.spec ?? {};
  return (
    (spec.containers ?? []).find((c: any) => c.name === PROXY_CONTAINER) ??
    (spec.initContainers ?? []).find(
      (c: any) => c.name === PROXY_CONTAINER && c.restartPolicy === 'Always'
    )
  );
}

/**
 * Mesh state of a pod. The pod's own spec is authoritative: an injected
 * `istio-proxy` container means sidecar regardless of namespace labels.
 */
export function podMeshState(
  pod: KubeObject | undefined | null,
  namespace?: KubeObject | null,
  injectors?: InjectorState | null
): MeshState {
  if (!pod) return { mode: 'unknown', reason: 'pod not loaded' };

  const infra = istioInfraRole(pod);
  if (infra) {
    return { mode: 'infra', reason: `${infra}, part of the Istio data plane` };
  }

  const hasProxy = !!proxyContainer(pod);
  const labels = labelsOf(pod) ?? {};
  const annotations = annotationsOf(pod) ?? {};

  if (hasProxy) {
    return { mode: 'sidecar', reason: `pod has an ${PROXY_CONTAINER} container` };
  }

  const podDataplane = labels[DATAPLANE_MODE];
  if (podDataplane === 'none') {
    return { mode: 'out-of-mesh', reason: `pod labelled ${DATAPLANE_MODE}=none (opted out)` };
  }
  // Neither data plane reaches these: istio-cni cannot redirect a network
  // namespace the pod does not own, and the injector skips them too.
  if ((pod.jsonData as any)?.spec?.hostNetwork) {
    return {
      mode: 'out-of-mesh',
      reason: 'host-network pods are never captured by ztunnel, and the injector skips them',
    };
  }
  if (podDataplane === 'ambient') {
    return { mode: 'ambient', reason: `pod labelled ${DATAPLANE_MODE}=ambient` };
  }

  const nsState = namespaceMeshState(namespace, injectors);
  if (nsState.mode === 'unknown') {
    // The pod itself said nothing and the namespace is unreadable, so the only
    // honest answer is that we do not know.
    return { mode: 'unknown', reason: nsState.reason };
  }
  if (nsState.mode === 'ambient') {
    return { mode: 'ambient', reason: nsState.reason };
  }
  // Both labels: istio-cni only leaves out pods that have a sidecar, so one
  // without is eligible for ambient, even though new pods in the namespace get
  // a sidecar. The labels say the same with no ztunnel installed, so the pod
  // counts as ambient only once Istio has marked it enrolled.
  const outcome = podInjection(labelsOf(namespace), labels, namespace?.cluster, injectors);
  const restartReason = restartClause(outcome);
  // The API server reads only labels; the annotation is read by istiod,
  // which is not reached when its webhook fails.
  const optedOut = injectionOptedOut(labels, annotations);
  const optOut = `${SIDECAR_INJECT_ANNOTATION}=false`;
  if (nsState.ambientIgnored) {
    const restart = optedOut
      ? outcome === 'rejected'
        ? `it opts out of injection (${optOut}), but ${restartReason}`
        : `it opts out of injection (${optOut})`
      : nsState.injectorUnverified
      ? 'a restart injects a sidecar, which takes precedence, only if a sidecar injector selects the namespace (not verified)'
      : restartReason ?? 'a restart would inject a sidecar, which takes precedence';
    const start = `namespace labelled ${DATAPLANE_MODE}=ambient and this pod has no sidecar`;
    return annotations[AMBIENT_REDIRECTION] === 'enabled'
      ? {
          mode: 'ambient',
          reason: `${start}; Istio enrolled it in ambient (${AMBIENT_REDIRECTION}), so ztunnel captures it; ${restart}`,
        }
      : {
          mode: 'out-of-mesh',
          reason: `${start}, but Istio has not marked it enrolled in ambient (${AMBIENT_REDIRECTION}), so ztunnel does not capture it (is ztunnel running?); ${restart}`,
        };
  }
  if (nsState.mode === 'sidecar') {
    if (optedOut) {
      return {
        mode: 'out-of-mesh',
        reason:
          outcome === 'rejected'
            ? `injection disabled on the pod (${optOut}), but ${restartReason}`
            : `injection disabled on the pod (${optOut})`,
      };
    }
    // Namespace says inject, but this pod has no proxy -- it predates the
    // label or was never restarted. Worth flagging rather than claiming mesh.
    return {
      mode: 'out-of-mesh',
      reason: nsState.injectorUnverified
        ? 'namespace labels ask for injection but this pod has no sidecar (restart required? sidecar injector not verified)'
        : restartReason
        ? `namespace enables injection but this pod has no sidecar, and ${restartReason}`
        : 'namespace enables injection but this pod has no sidecar (restart required?)',
    };
  }
  return { mode: 'out-of-mesh', reason: nsState.reason };
}

/**
 * Istio's own components, which are data plane rather than workloads *in* the
 * mesh. ztunnel and waypoint pods both run a container named `istio-proxy`, so
 * container sniffing alone labels them "Sidecar" -- wrong, and it inflates the
 * sidecar count on an ambient cluster.
 *
 * Note this cannot be done by checking `istio.io/dataplane-mode=none` instead:
 * Istio stamps that same label onto genuinely sidecar-injected pods to keep
 * them out of ambient, so that check would flip real sidecars to out-of-mesh.
 */
export function istioInfraRole(pod: KubeObject | undefined | null): string | undefined {
  const labels = labelsOf(pod) ?? {};

  if (labels[GATEWAY_MANAGED]) {
    return labels[GATEWAY_CLASS_NAME] === WAYPOINT_GATEWAY_CLASS
      ? 'waypoint proxy'
      : 'Istio gateway proxy';
  }
  if (labels[PART_OF] === 'istio') {
    const name = labels[APP_NAME] ?? labels['app'];
    return name ? `Istio ${name}` : 'Istio component';
  }
  return undefined;
}

/** A waypoint is a Gateway whose class is `istio-waypoint`. */
export function isWaypoint(gateway: KubeObject | undefined | null): boolean {
  return (gateway?.jsonData as any)?.spec?.gatewayClassName === WAYPOINT_GATEWAY_CLASS;
}

/** What a waypoint intercepts: `service` (default), `workload`, `all`, or `none`. */
export function waypointFor(gateway: KubeObject): string {
  return (labelsOf(gateway) ?? {})[WAYPOINT_FOR] ?? 'service';
}

export interface WaypointBinding {
  /** Waypoint name, or undefined when the object opts out. */
  name?: string;
  namespace?: string;
  /** Where the binding came from, for display. */
  source: 'object' | 'namespace' | 'none';
  /** True when `istio.io/use-waypoint=none` explicitly disables enrolment. */
  disabled: boolean;
}

/**
 * Resolves which waypoint an object (Service, Pod or Namespace) is enrolled
 * with. Object-level labels win over the namespace default, and the literal
 * value `none` opts out entirely.
 */
export function resolveWaypoint(
  obj: KubeObject | undefined | null,
  namespace: KubeObject | undefined | null
): WaypointBinding {
  const objLabels = labelsOf(obj) ?? {};
  const nsLabels = labelsOf(namespace) ?? {};

  const own = objLabels[USE_WAYPOINT];
  if (own) {
    if (own === 'none') return { source: 'object', disabled: true };
    return {
      name: own,
      namespace: objLabels[USE_WAYPOINT_NAMESPACE] ?? obj?.metadata?.namespace,
      source: 'object',
      disabled: false,
    };
  }

  const inherited = nsLabels[USE_WAYPOINT];
  if (inherited) {
    if (inherited === 'none') return { source: 'namespace', disabled: true };
    return {
      name: inherited,
      namespace: nsLabels[USE_WAYPOINT_NAMESPACE] ?? namespace?.metadata?.name,
      source: 'namespace',
      disabled: false,
    };
  }

  return { source: 'none', disabled: false };
}

/** Does a label selector (matchLabels only, as Istio uses) match these labels? */
export function matchLabels(
  selector: Record<string, string> | undefined,
  labels: Record<string, string> | undefined
): boolean {
  if (!selector || Object.keys(selector).length === 0) return true;
  if (!labels) return false;
  return Object.entries(selector).every(([k, v]) => labels[k] === v);
}

/**
 * The Namespace object `obj` lives in. In a multi-cluster view the namespace
 * list holds every selected cluster, so the cluster has to match too.
 */
export function namespaceOf(
  obj: KubeObject,
  namespaces: KubeObject[] | null | undefined
): KubeObject | null {
  return (
    (namespaces ?? []).find(
      n => n.cluster === obj.cluster && n.metadata.name === obj.metadata.namespace
    ) ?? null
  );
}

/**
 * A waypoint's key for {@link waypointCoverage}.
 * `istioctl waypoint apply` names every waypoint `waypoint`, so with several
 * clusters selected `default/waypoint` alone names more than one.
 */
export function waypointKey(cluster: string | undefined, namespace?: string, name?: string) {
  return `${cluster ?? ''}/${namespace ?? ''}/${name ?? ''}`;
}

export interface WaypointCoverage {
  services: Array<{ name: string; namespace: string; source: string }>;
  namespaces: string[];
}

/**
 * What each waypoint covers, by {@link waypointKey}: the namespaces whose label
 * points at it, and the Services that point at it with their own label. A
 * label only names a waypoint in its own cluster.
 */
export function waypointCoverage(
  namespaces: KubeObject[] | null | undefined,
  services: KubeObject[] | null | undefined
): Map<string, WaypointCoverage> {
  const map = new Map<string, WaypointCoverage>();
  const entry = (k: string) => {
    const e = map.get(k) ?? { services: [], namespaces: [] };
    map.set(k, e);
    return e;
  };
  (namespaces ?? []).forEach(ns => {
    const binding = resolveWaypoint(ns, ns);
    if (!binding.name || binding.disabled) return;
    entry(
      waypointKey(ns.cluster, binding.namespace ?? ns.metadata.name, binding.name)
    ).namespaces.push(ns.metadata.name);
  });
  (services ?? []).forEach(svc => {
    // Only a Service's own label counts here, so its namespace is not needed.
    const binding = resolveWaypoint(svc, null);
    if (!binding.name || binding.disabled || binding.source !== 'object') return;
    entry(
      waypointKey(svc.cluster, binding.namespace ?? svc.metadata.namespace, binding.name)
    ).services.push({
      name: svc.metadata.name,
      namespace: svc.metadata.namespace ?? '',
      source: binding.source,
    });
  });
  return map;
}

/**
 * The live pods a workload runs: same namespace, labels matching
 * `spec.selector`. Evicted and completed pods are left out, they are in no
 * mesh any more and would skew the count.
 */
export function workloadPods(workload: KubeObject, pods: KubeObject[]): KubeObject[] {
  // shortcut: matchExpressions are ignored, upgrade if a workload needs them to tell its pods apart
  const selector = (workload.jsonData as any)?.spec?.selector?.matchLabels;
  // An empty selector would match every pod; a CronJob has none at all.
  if (!selector || Object.keys(selector).length === 0) return [];
  return pods.filter(pod => {
    const phase = (pod.jsonData as any)?.status?.phase;
    return (
      // In a multi-cluster view the pod list holds every selected cluster.
      pod.cluster === workload.cluster &&
      pod.metadata.namespace === workload.metadata.namespace &&
      phase !== 'Succeeded' &&
      phase !== 'Failed' &&
      matchLabels(selector, labelsOf(pod))
    );
  });
}

// When a workload's pods disagree, name the mesh mode some of them are in.
const MODE_ORDER: MeshMode[] = ['sidecar', 'ambient', 'infra', 'out-of-mesh', 'unknown'];

/**
 * Mesh state of a workload, read from its pods rather than its pod template:
 * the proxy is injected when a pod is admitted, so a template never has it.
 * Undefined when the workload has no pods.
 */
export function workloadMeshState(
  pods: KubeObject[],
  namespace?: KubeObject | null,
  injectors?: InjectorState | null
): MeshState | undefined {
  const states = pods.map(pod => podMeshState(pod, namespace, injectors));
  const mode = MODE_ORDER.find(m => states.some(s => s.mode === m));
  if (!mode) return undefined;

  const inMode = states.filter(s => s.mode === mode);
  const others = states.filter(s => s.mode !== mode);
  if (others.length === 0) return inMode[0];
  return {
    ...inMode[0],
    share: `${inMode.length}/${states.length}`,
    reason: `${others.length} of ${states.length} pods differ, for example: ${others[0].reason}`,
  };
}
