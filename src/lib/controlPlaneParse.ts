/**
 * Where the Istio control plane runs.
 *
 * Kept free of Headlamp and React imports so the rule can be tested without a
 * cluster; the hook in ./controlPlane.ts wires it to the API.
 */
import type { ListState } from './access';
import { ISTIO_SYSTEM_NAMESPACE, KUBE_SYSTEM_NAMESPACE } from './labels';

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
 * The namespace of the istiod Deployments found across the cluster, e.g.
 * `aks-istio-system` on the AKS add-on. `istio-system` wins when istiod runs
 * there too, and is the fallback when none can be listed.
 */
export function controlPlaneNamespace(istiods: { metadata: { namespace?: string } }[]): string {
  const namespaces = istiods.map(d => d.metadata.namespace ?? '').filter(Boolean);
  if (namespaces.length === 0 || namespaces.includes(ISTIO_SYSTEM_NAMESPACE)) {
    return ISTIO_SYSTEM_NAMESPACE;
  }
  return namespaces.sort()[0];
}

/**
 * Whether the control-plane namespace is known rather than the fallback: an
 * istiod was found, or the lookup answered everywhere and found none. A lookup
 * that failed, with a 403 or a 500 alike, may have missed an istiod outside
 * `istio-system`.
 */
export function controlPlaneNamespaceKnown(istiodFound: boolean, lookup: ListState): boolean {
  return istiodFound || lookup === 'complete';
}

/**
 * Where to look for ztunnel and istio-cni. They usually sit next to istiod,
 * but can stay in `istio-system` when only istiod was moved, and GKE needs them
 * in `kube-system` for its node-critical priority class quota.
 */
export function dataPlaneNamespaces(namespace: string): string[] {
  return [...new Set([namespace, ISTIO_SYSTEM_NAMESPACE, KUBE_SYSTEM_NAMESPACE])];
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
  /**
   * An istiod was found, by that lookup or in the Deployment list of the
   * namespace it settled on. With the lookup incomplete that namespace is
   * `istio-system`, which wins whenever istiod runs there, so finding one
   * there settles the namespace as well.
   */
  istiodFound: boolean;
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
}

/**
 * Whether a missing ztunnel or istio-cni is absent or only unseen. They are
 * looked for next to istiod, so a search that never learnt where istiod runs
 * proves nothing by coming back empty, however cleanly the fallback
 * namespaces answered. A DaemonSet that was found is found either way.
 */
export function dataPlaneStatus(inputs: DataPlaneInputs): DataPlaneStatus {
  const namespaceKnown = controlPlaneNamespaceKnown(inputs.istiodFound, inputs.discovery);
  // Until the lookup answers the fallback is being searched, and an empty
  // answer there would flash "unknown" before the real namespace is read.
  const namespacePending =
    !namespaceKnown && (inputs.discovery === 'loading' || inputs.istiodList === 'loading');
  const loading = inputs.daemonSetsLoading || namespacePending;
  const unknown = (found: boolean) =>
    !loading &&
    (dataPlaneResourceUnknown(inputs.daemonSetErrors, found) || (!found && !namespaceKnown));
  return {
    loading,
    ztunnelUnknown: unknown(inputs.ztunnelFound),
    cniUnknown: unknown(inputs.cniFound),
    namespaceUnconfirmed: !namespaceKnown,
    listFailed: dataPlaneResourceUnknown(inputs.daemonSetErrors, false),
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
      text: 'the namespace istiod runs in could not be found (the cluster-wide Deployment list failed), so DaemonSets were looked for only in ',
      namespaces: gap.dataPlaneNamespaces,
    });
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
 * The image tag of the first istiod deployment, e.g. `1.30.1-distroless`.
 *
 * Only the last path segment can carry the tag, since a registry host may
 * have a port, and a digest-pinned image ends in `@sha256:...` after it.
 */
export function istiodVersion(istiod: { jsonData?: any }[]): string | undefined {
  const image: string | undefined =
    istiod?.[0]?.jsonData?.spec?.template?.spec?.containers?.[0]?.image;
  if (!image) return undefined;
  const name = image.split('@')[0];
  const lastSegment = name.slice(name.lastIndexOf('/') + 1);
  const colon = lastSegment.indexOf(':');
  return colon === -1 ? undefined : lastSegment.slice(colon + 1) || undefined;
}
