/**
 * Where the Istio control plane runs.
 *
 * Kept free of Headlamp and React imports so the rule can be tested without a
 * cluster; the hook in ./controlPlane.ts wires it to the API.
 */
import type { ListState } from './access';
import { ISTIO_SYSTEM_NAMESPACE, KUBE_SYSTEM_NAMESPACE, REVISION } from './labels';

const ISTIOD_APP = 'istiod';

/** Label selector for istiod Deployments, revisioned ones included. */
export const ISTIOD_SELECTOR = `app=${ISTIOD_APP}`;

/** An istiod Deployment, by name or by the label discovery uses. */
export function isIstiod(d: {
  metadata: { name: string; labels?: Record<string, string> };
}): boolean {
  return d.metadata.name.startsWith('istiod') || d.metadata.labels?.app === ISTIOD_APP;
}

/**
 * A Deployment's replica counts, from a Headlamp object (`spec` and `status`
 * getters) or raw JSON (`jsonData`).
 */
interface ReplicaCarrier {
  spec?: { replicas?: number | null } | null;
  status?: { replicas?: number | null } | null;
  // Headlamp types `jsonData.spec` without `replicas`, so it is read loosely.
  jsonData?: any;
}

/**
 * An istiod Deployment that runs or is meant to: `spec.replicas` above zero,
 * or Pods still left (`status.replicas`). One scaled to zero whose Pods are
 * gone, such as an installation or revision left behind, serves no proxy.
 * While it scales down its old Pods can still serve proxies, so it counts
 * until they are gone. Ready replicas are not counted, so an istiod that is
 * crashing or rolling out still counts. The API server sets a missing
 * `spec.replicas` to 1, so a Deployment without one counts too.
 */
export function isRunningIstiod(d: ReplicaCarrier): boolean {
  const spec = d.spec ?? d.jsonData?.spec;
  const status = d.status ?? d.jsonData?.status;
  return (spec?.replicas ?? 1) > 0 || (status?.replicas ?? 0) > 0;
}

/**
 * The istiods that serve proxies: the running ones, or all of them when every
 * one is scaled to zero, so a stopped control plane is still described.
 */
export function preferRunningIstiods<T extends ReplicaCarrier>(istiods: T[]): T[] {
  const running = istiods.filter(isRunningIstiod);
  return running.length > 0 ? running : istiods;
}

/**
 * Whether any of these Deployments is an istiod that runs: what settles the
 * control-plane namespace when the cluster-wide lookup failed.
 */
export function hasRunningIstiod(
  deployments: (ReplicaCarrier & {
    metadata: { name: string; labels?: Record<string, string> };
  })[]
): boolean {
  return deployments.some(d => isIstiod(d) && isRunningIstiod(d));
}

/**
 * How the Overview counts istiod Deployments: `2 istiod deployments, 1 scaled
 * to zero`. `stopped` when every one is scaled to zero, so none serves proxies.
 */
export function istiodDeploymentSummary(istiods: ReplicaCarrier[]): {
  text: string;
  stopped: boolean;
} {
  const total = istiods.length;
  const scaledDown = istiods.filter(d => !isRunningIstiod(d)).length;
  const base = `${total} istiod deployment${total === 1 ? '' : 's'}`;
  const stopped = total > 0 && scaledDown === total;
  if (stopped) return { text: `${base}, ${total === 1 ? '' : 'all '}scaled to zero`, stopped };
  return { text: scaledDown > 0 ? `${base}, ${scaledDown} scaled to zero` : base, stopped };
}

/**
 * Every namespace a running istiod was found in (`preferRunningIstiods`),
 * sorted, e.g. `aks-istio-system` on the AKS add-on. The control-plane
 * namespace is chosen among these.
 */
export function controlPlaneNamespaces(
  istiods: (ReplicaCarrier & { metadata: { namespace?: string } })[]
): string[] {
  return [
    ...new Set(
      preferRunningIstiods(istiods)
        .map(d => d.metadata.namespace ?? '')
        .filter(Boolean)
    ),
  ].sort();
}

/**
 * Every namespace any istiod was found in, scaled to zero or not, sorted.
 * ztunnel and istio-cni are looked for in all of them: after the control
 * plane moves, they can stay next to the istiod left behind.
 */
export function istiodNamespaces(istiods: { metadata: { namespace?: string } }[]): string[] {
  return [...new Set(istiods.map(d => d.metadata.namespace ?? '').filter(Boolean))].sort();
}

/**
 * The namespace the control plane is read from (mesh config, istiod list):
 * one of `controlPlaneNamespaces`. `istio-system` wins when istiod runs there
 * too, and is the fallback when none can be listed.
 */
export function controlPlaneNamespace(
  istiods: (ReplicaCarrier & { metadata: { namespace?: string } })[]
): string {
  const namespaces = controlPlaneNamespaces(istiods);
  if (namespaces.length === 0 || namespaces.includes(ISTIO_SYSTEM_NAMESPACE)) {
    return ISTIO_SYSTEM_NAMESPACE;
  }
  return namespaces[0];
}

/**
 * The mesh config ConfigMap a revision's istiod reads: `istio` for the
 * default revision, `istio-<rev>` otherwise, as the istiod chart names it.
 */
function meshConfigNameOf(revision: string): string {
  return revision === 'default' ? 'istio' : `istio-${revision}`;
}

/**
 * The extra ConfigMaps an istiod merges into its mesh config
 * (`SHARED_MESH_CONFIG`, pilot/pkg/features/pilot.go). `undefined` when that
 * cannot be read from the Deployment: the value comes from `valueFrom`, or a
 * container takes variables from `envFrom`.
 */
function sharedMeshConfigsOf(d: ReplicaCarrier): string[] | undefined {
  const spec = (d.spec ?? d.jsonData?.spec) as any;
  const containers: any[] = spec?.template?.spec?.containers ?? [];
  if (containers.some(c => (c?.envFrom ?? []).length > 0)) return undefined;
  const shared = containers.flatMap(c =>
    (c?.env ?? []).filter((e: any) => e?.name === 'SHARED_MESH_CONFIG')
  );
  if (shared.some(e => e?.valueFrom)) return undefined;
  return shared.map(e => e?.value).filter((v): v is string => typeof v === 'string' && !!v);
}

/**
 * The mesh config ConfigMaps the running istiods in `namespace` read by their
 * revision: `istio` for the default revision, `istio-<rev>` otherwise.
 * `SHARED_MESH_CONFIG` ones are not listed, since they only add to these.
 */
export function runningMeshConfigNames(
  istiods: (ReplicaCarrier & {
    metadata: { namespace?: string; labels?: Record<string, string> };
  })[],
  namespace: string
): string[] {
  const names = istiods
    .filter(d => d.metadata.namespace === namespace && isRunningIstiod(d))
    .map(d => meshConfigNameOf(d.metadata.labels?.[REVISION] || 'default'));
  return [...new Set(names)].sort();
}

/**
 * The mesh config ConfigMaps that no running istiod in `namespace` reads:
 * those of revisions whose every istiod there is scaled to zero (`istio` for
 * the default revision, `istio-<rev>` otherwise), except one a running istiod
 * merges in through `SHARED_MESH_CONFIG`. A ConfigMap with no istiod at all
 * is not listed, since it cannot be told apart from one read elsewhere.
 * Empty when no istiod runs there, so a stopped control plane is still
 * described, and when a running istiod's `SHARED_MESH_CONFIG` cannot be read,
 * since it may name any of them.
 */
export function stoppedMeshConfigNames(
  istiods: (ReplicaCarrier & {
    metadata: { namespace?: string; labels?: Record<string, string> };
  })[],
  namespace: string
): string[] {
  const here = istiods.filter(d => d.metadata.namespace === namespace);
  const revisionOf = (d: (typeof here)[number]) => d.metadata.labels?.[REVISION] || 'default';
  const runningIstiods = here.filter(isRunningIstiod);
  if (runningIstiods.length === 0) return [];
  const shared = runningIstiods.map(sharedMeshConfigsOf);
  if (shared.some(names => names === undefined)) return [];
  const read = new Set([
    ...runningIstiods.map(d => meshConfigNameOf(revisionOf(d))),
    ...shared.flatMap(names => names ?? []),
  ]);
  const stopped = here.filter(d => !isRunningIstiod(d)).map(d => meshConfigNameOf(revisionOf(d)));
  return [...new Set(stopped)].filter(name => !read.has(name)).sort();
}

/**
 * Whether the control-plane namespace is known rather than the fallback: a
 * running istiod was found (`isRunningIstiod`), or the lookup answered
 * everywhere and found none. A lookup that failed, with a 403 or a 500 alike,
 * may have missed an istiod outside `istio-system`, and one scaled to zero
 * there does not show where the live control plane runs. Nor does a lookup
 * that cluster settings limited to some namespaces (`scoped`): it answers in
 * full without reading the others.
 */
export function controlPlaneNamespaceKnown(
  runningIstiodFound: boolean,
  lookup: ListState,
  scoped = false
): boolean {
  return runningIstiodFound || (lookup === 'complete' && !scoped);
}

/**
 * The namespaces of `namespaces` that cluster settings leave out in some
 * selected cluster. Headlamp drops them even from a list that names them
 * (`makeListRequests`), and the list still answers in full.
 */
export function hiddenBySettings(
  namespaces: readonly string[],
  clusters: readonly string[],
  allowedFor: (cluster: string) => readonly string[]
): string[] {
  return namespaces.filter(ns =>
    clusters.some(cluster => {
      const allowed = allowedFor(cluster);
      return allowed.length > 0 && !allowed.includes(ns);
    })
  );
}

/**
 * Where to look for ztunnel and istio-cni. They usually sit next to istiod,
 * so every namespace an istiod was found in is searched, one scaled to zero
 * included since they can stay behind when the control plane moves, and
 * they can stay in `istio-system` when only istiod was moved. GKE needs them in
 * `kube-system` for its node-critical priority class quota.
 */
export function dataPlaneNamespaces(namespace: string, istiodNamespaces: string[] = []): string[] {
  return [
    ...new Set([namespace, ...istiodNamespaces, ISTIO_SYSTEM_NAMESPACE, KUBE_SYSTEM_NAMESPACE]),
  ];
}

/** Namespaces where DaemonSet listing failed with Forbidden. */
export function forbiddenDataPlaneNamespaces(
  errors: ({ status?: number; namespace?: string } | null | undefined)[] | null | undefined
): string[] {
  return [
    ...new Set(
      (errors ?? [])
        .filter(error => error?.status === 403)
        .map(error => error?.namespace)
        .filter((namespace): namespace is string => Boolean(namespace))
    ),
  ];
}

/**
 * A missing DaemonSet is unknown if listing failed in any namespace. Only a
 * 404 is an answer; a 500 or a dropped request says no more than a 403.
 */
export function dataPlaneResourceUnknown(
  errors: ({ status?: number } | null | undefined)[] | null | undefined,
  resourceFound: boolean
): boolean {
  return !resourceFound && (errors ?? []).some(error => Boolean(error) && error?.status !== 404);
}

/** What `useMeshStatus` reads before it can say whether ztunnel and istio-cni exist. */
export interface DataPlaneInputs {
  /** The cluster-wide istiod lookup that picks the control-plane namespace. */
  discovery: ListState;
  /** Cluster settings limited that lookup to some namespaces. */
  discoveryScoped?: boolean;
  /** Namespaces to search that cluster settings leave out (`hiddenBySettings`). */
  hiddenNamespaces?: string[];
  /**
   * A running istiod (`isRunningIstiod`) was found, by that lookup or in the
   * Deployment list of the namespace it settled on. With the lookup
   * incomplete that namespace is `istio-system`, which wins whenever istiod
   * runs there, so finding one running there settles the namespace as well.
   * One scaled to zero does not: the live control plane may run elsewhere.
   */
  runningIstiodFound: boolean;
  /** The Deployment list of the namespace the lookup settled on. */
  istiodList: ListState;
  daemonSetsLoading: boolean;
  daemonSetErrors: ({ status?: number } | null | undefined)[] | null | undefined;
  ztunnelFound: boolean;
  cniFound: boolean;
}

export interface DataPlaneStatus {
  /** The DaemonSets, or the namespace to read them in, are still being looked up. */
  loading: boolean;
  /** No ztunnel was found, but the search could have missed it. */
  ztunnelUnknown: boolean;
  /** No istio-cni was found, but the search could have missed it. */
  cniUnknown: boolean;
  /**
   * The control-plane namespace was not found, so ztunnel and istio-cni were
   * looked for only in the fallback namespaces.
   */
  namespaceUnconfirmed: boolean;
  /** Listing DaemonSets failed in at least one of the namespaces searched. */
  listFailed: boolean;
  /** The namespace was not found because cluster settings limited the lookup. */
  namespaceScoped: boolean;
  /** Namespaces searched that cluster settings left out. */
  hiddenNamespaces: string[];
}

/**
 * Whether a missing ztunnel or istio-cni is absent or only unseen. They are
 * looked for next to istiod, so a search that never learnt where istiod runs
 * proves nothing by coming back empty, however cleanly the fallback
 * namespaces answered. A DaemonSet that was found is found either way.
 */
export function dataPlaneStatus(inputs: DataPlaneInputs): DataPlaneStatus {
  const namespaceKnown = controlPlaneNamespaceKnown(
    inputs.runningIstiodFound,
    inputs.discovery,
    inputs.discoveryScoped
  );
  const hidden = inputs.hiddenNamespaces ?? [];
  // Until the lookup answers the fallback is being searched, and an empty
  // answer there would flash "unknown" before the real namespace is read.
  const namespacePending =
    !namespaceKnown && (inputs.discovery === 'loading' || inputs.istiodList === 'loading');
  const loading = inputs.daemonSetsLoading || namespacePending;
  const unknown = (found: boolean) =>
    !loading &&
    (dataPlaneResourceUnknown(inputs.daemonSetErrors, found) ||
      (!found && (!namespaceKnown || hidden.length > 0)));
  return {
    loading,
    ztunnelUnknown: unknown(inputs.ztunnelFound),
    cniUnknown: unknown(inputs.cniFound),
    namespaceUnconfirmed: !namespaceKnown,
    listFailed: dataPlaneResourceUnknown(inputs.daemonSetErrors, false),
    namespaceScoped:
      !namespaceKnown && Boolean(inputs.discoveryScoped) && inputs.discovery === 'complete',
    hiddenNamespaces: hidden,
  };
}

/** What `useMeshStatus` reports about a data-plane search that may have missed something. */
export interface DataPlaneGap {
  dataPlaneNamespaceUnconfirmed: boolean;
  dataPlaneListFailed: boolean;
  /** The namespaces the DaemonSets were listed in. */
  dataPlaneNamespaces: string[];
  /** Those of them that refused the list. */
  dataPlaneForbiddenNamespaces: string[];
  /** The namespace istiod runs in was not found because cluster settings limited the lookup. */
  dataPlaneNamespaceScoped?: boolean;
  /** Those of them that cluster settings leave out. */
  dataPlaneHiddenNamespaces?: string[];
}

/** One cause, with the namespaces it names kept apart so a page can set them as code. */
export interface DataPlaneUnknownReason {
  /** Reads on into `namespaces`, when there are any. */
  text: string;
  namespaces: string[];
}

/**
 * Why a missing ztunnel or istio-cni could not be confirmed, as clauses to
 * follow "could not be confirmed:". Being refused DaemonSets and not finding
 * istiod's namespace are fixed by different permissions, so each is named,
 * in the same order as {@link dataPlaneUnknownDetail}.
 */
export function dataPlaneUnknownReasons(gap: DataPlaneGap): DataPlaneUnknownReason[] {
  const reasons: DataPlaneUnknownReason[] = [];
  if (gap.dataPlaneListFailed) {
    reasons.push(
      gap.dataPlaneForbiddenNamespaces.length > 0
        ? { text: 'DaemonSet access was denied in ', namespaces: gap.dataPlaneForbiddenNamespaces }
        : { text: 'DaemonSets could not be listed in one or more namespaces', namespaces: [] }
    );
  }
  if (gap.dataPlaneNamespaceUnconfirmed) {
    reasons.push({
      text: gap.dataPlaneNamespaceScoped
        ? 'no running istiod is in the namespaces cluster settings allow, so the namespace it runs in is not known'
        : 'the namespace istiod runs in could not be found (the cluster-wide Deployment list failed), so DaemonSets were looked for only in ',
      namespaces: gap.dataPlaneNamespaceScoped ? [] : gap.dataPlaneNamespaces,
    });
  }
  const hidden = gap.dataPlaneHiddenNamespaces ?? [];
  if (hidden.length > 0) {
    reasons.push({ text: 'cluster settings leave out ', namespaces: hidden });
  }
  return reasons;
}

/** The same clauses as plain text. */
export function dataPlaneUnknownReasonText(gap: DataPlaneGap): string[] {
  return dataPlaneUnknownReasons(gap).map(r => r.text + r.namespaces.join(', '));
}

/** The same, short enough for a stat card. */
export function dataPlaneUnknownDetail(gap: DataPlaneGap): string {
  return [
    gap.dataPlaneListFailed
      ? gap.dataPlaneForbiddenNamespaces.length > 0
        ? `Access denied in ${gap.dataPlaneForbiddenNamespaces.join(', ')}`
        : 'DaemonSet listing failed'
      : '',
    gap.dataPlaneNamespaceUnconfirmed ? 'istiod namespace not found' : '',
    gap.dataPlaneHiddenNamespaces?.length
      ? `hidden by cluster settings: ${gap.dataPlaneHiddenNamespaces.join(', ')}`
      : '',
  ]
    .filter(Boolean)
    .join('; ');
}

/** A Google-managed control plane, from a Cloud Service Mesh `ControlPlaneRevision`. */
export interface ManagedControlPlane {
  /** Revision name, which is also the channel: `asm-managed`, `asm-managed-rapid`, ... */
  name: string;
  /** The `Reconciled` condition; undefined while GKE has not reported it or says `Unknown`. */
  reconciled?: boolean;
}

/**
 * Managed Cloud Service Mesh runs istiod outside the cluster, so there is no
 * Deployment to find. What it leaves behind is a `ControlPlaneRevision` per
 * channel in `istio-system`.
 */
export function managedControlPlanes(
  revisions: { metadata: { name: string }; status?: { conditions?: any[] } }[]
): ManagedControlPlane[] {
  return revisions.map(r => {
    const cond = (r.status?.conditions ?? []).find(c => c?.type === 'Reconciled');
    return {
      name: r.metadata.name,
      reconciled: cond?.status === 'True' ? true : cond?.status === 'False' ? false : undefined,
    };
  });
}

/** What to say next to the managed revisions; empty when all are reconciled. */
export function managedStatusNote(managed: ManagedControlPlane[]): string {
  if (managed.some(m => m.reconciled === false)) return ' (not reconciled)';
  if (managed.some(m => m.reconciled === undefined)) return ' (status pending)';
  return '';
}

/** What the cluster's CRD list says about the CRD named `name`. */
export function crdState(
  crds: { metadata: { name: string } }[] | null | undefined,
  error: unknown,
  name: string
): 'loading' | 'unreadable' | 'present' | 'absent' {
  // A failed apiVersion probe returns an empty list along with the error, so
  // check the error first or a denied CRD list would read as "absent".
  if (error) return 'unreadable';
  if (!crds) return 'loading';
  return crds.some(crd => crd.metadata.name === name) ? 'present' : 'absent';
}

/**
 * How far the ControlPlaneRevision lookup got. `crd` is what the cluster's CRD
 * list says about the ControlPlaneRevision CRD.
 *
 * Kubernetes answers 403, not 404, for a resource that does not exist when the
 * account has no broad read access. So a 403 only means "cannot tell" where
 * the CRD is not known to be absent.
 */
export function managedLookup(
  crd: 'loading' | 'unreadable' | 'present' | 'absent',
  revisionsLoaded: boolean,
  errors: ({ status?: number } | null | undefined)[] | null | undefined
): 'pending' | 'forbidden' | 'settled' {
  if (crd === 'loading') return 'pending';
  if (crd === 'absent') return 'settled';
  if ((errors ?? []).some(error => error?.status === 403)) return 'forbidden';
  return revisionsLoaded || errors?.length ? 'settled' : 'pending';
}

/** What `useMeshStatus` reads before it can say anything about the control plane. */
export interface ControlPlaneInputs {
  istiodFound: boolean;
  managedFound: boolean;
  /** The cluster-wide istiod lookup is still running. */
  namespaceLoading: boolean;
  /** The cluster-wide istiod lookup found nothing and failed somewhere. */
  namespaceUnknown: boolean;
  /** The cluster-wide istiod lookup was refused with a 403. */
  namespaceDenied: boolean;
  deploymentsLoading: boolean;
  deploymentErrors: ({ status?: number } | null | undefined)[] | null | undefined;
  revisions: 'pending' | 'forbidden' | 'settled';
}

/**
 * Whether the control plane is still being checked, or is missing only because
 * this account could not look. "Not found" is claimed only when every lookup
 * that could have found one was allowed to answer.
 */
export function controlPlaneStatus(inputs: ControlPlaneInputs): {
  loading: boolean;
  unknown: boolean;
  managedUnknown: boolean;
  /** A Deployment lookup was refused, rather than only failing. */
  denied: boolean;
} {
  const deploymentErrors = inputs.deploymentErrors ?? [];
  // A 500 or a dropped request hides an istiod as well as a 403 does; only
  // the wording differs.
  const deploymentsFailed =
    inputs.namespaceUnknown ||
    deploymentErrors.some(error => Boolean(error) && error?.status !== 404);
  const revisionsForbidden = inputs.revisions === 'forbidden';
  return {
    // The revisions only matter without an istiod; do not hold a regular
    // cluster on a probe that is expected to 404.
    loading:
      inputs.namespaceLoading ||
      inputs.deploymentsLoading ||
      (!inputs.istiodFound && inputs.revisions === 'pending'),
    unknown:
      !inputs.istiodFound && !inputs.managedFound && (deploymentsFailed || revisionsForbidden),
    managedUnknown: revisionsForbidden && !deploymentsFailed,
    denied: inputs.namespaceDenied || deploymentErrors.some(error => error?.status === 403),
  };
}

/**
 * The image tag of the first istiod deployment that runs (`preferRunningIstiods`),
 * e.g. `1.30.1-distroless`. A revision scaled to zero serves no proxy.
 *
 * Only the last path segment can carry the tag, since a registry host may
 * have a port, and a digest-pinned image ends in `@sha256:...` after it.
 */
export function istiodVersion(istiod: { jsonData?: any }[]): string | undefined {
  const image: string | undefined = preferRunningIstiods(istiod ?? [])[0]?.jsonData?.spec?.template
    ?.spec?.containers?.[0]?.image;
  if (!image) return undefined;
  const name = image.split('@')[0];
  const lastSegment = name.slice(name.lastIndexOf('/') + 1);
  const colon = lastSegment.indexOf(':');
  return colon === -1 ? undefined : lastSegment.slice(colon + 1) || undefined;
}

/**
 * The image tag of every istiod that runs (`preferRunningIstiods`): the
 * versions that hand configuration to proxies.
 */
export function istiodVersions(istiod: { jsonData?: any }[]): (string | undefined)[] {
  return preferRunningIstiods(istiod ?? []).map(d => istiodVersion([d]));
}
