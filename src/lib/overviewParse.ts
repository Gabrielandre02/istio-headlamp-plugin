/**
 * What the Mesh Overview may say about the Namespace and CRD inventories.
 *
 * Kept free of Headlamp and React imports so the wording can be tested without
 * a cluster; ambient/Overview.tsx renders it.
 *
 * Both lists come back empty when they are refused or still pending, so an
 * empty list is only "none" once it answered (see ./access.ts). The counts
 * are totals only then too.
 *
 * Namespaces and CRDs are cluster-scoped, so a list is `partial` only when
 * some clusters answered and others did not; the wording says so.
 *
 * The Namespace list has one more way to be short: with allowed namespaces
 * set in a cluster's settings, Headlamp lists only those, and the list still
 * answers in full. That is `scoped`: what is listed is real, but it is not
 * the cluster. Other clusters may be listed in full, so the wording speaks of
 * the namespaces listed rather than of the allowed ones.
 */
import { ListState } from './access';

export interface EnrolmentCounts {
  ambient: number;
  sidecar: number;
}

/**
 * How far a list can be trusted.
 *
 * - `state`: see ListState.
 * - `pending`: some selected clusters have not answered yet. Only `partial`
 *   uses it, to tell them apart from the clusters that failed.
 * - `scoped`: the Namespace list of a cluster that answered held only the
 *   namespaces allowed in its settings.
 */
export interface Coverage {
  state: ListState;
  pending?: boolean;
  scoped?: boolean;
}

/**
 * True when a cluster whose namespaces are shown was listed only for the
 * namespaces allowed in its settings. A manual list (`allowedFor`) says so in
 * any Headlamp; a label selector shows only in the result, which Headlamp
 * marks `skipWatch` when it builds the list from those namespaces instead of
 * listing the cluster.
 *
 * Only clusters that answered count: the limit of a cluster that failed says
 * nothing about the rows shown. Without `clusterResults`, every selected
 * cluster is taken as answered.
 */
export function namespacesScoped(
  query: unknown,
  clusters: readonly string[],
  allowedFor: (cluster: string) => readonly string[]
): boolean {
  const results = (
    query as { clusterResults?: Record<string, { data?: { skipWatch?: boolean } }> | null }
  )?.clusterResults;
  const answered = results ? Object.keys(results) : clusters;
  return answered.some(
    cluster => allowedFor(cluster).length > 0 || results?.[cluster]?.data?.skipWatch === true
  );
}

/** True when every namespace of every selected cluster was read. */
function wholeMesh(coverage: Coverage): boolean {
  return coverage.state === 'complete' && !coverage.scoped;
}

/** The data plane mode card's value. */
export function dataPlaneMode(
  ambientEnabled: boolean,
  counts: EnrolmentCounts,
  coverage: Coverage
): string {
  if (!ambientEnabled) return 'Sidecar';
  // One sidecar namespace read is enough to say so; that none exists is only
  // known from a list of every namespace that answered everywhere.
  if (counts.sidecar > 0) return 'Ambient + sidecar';
  return wholeMesh(coverage) ? 'Ambient' : 'Ambient (sidecars unconfirmed)';
}

/**
 * True when the card's value rests on namespaces that were not all read,
 * so whether any namespace uses sidecars is not known.
 */
export function dataPlaneModeUnconfirmed(
  ambientEnabled: boolean,
  counts: EnrolmentCounts,
  coverage: Coverage
): boolean {
  return ambientEnabled && counts.sidecar === 0 && !wholeMesh(coverage);
}

/** Where the counts were taken from, when that is not every namespace. */
function readFrom(coverage: Coverage): string | undefined {
  if (coverage.state === 'partial') {
    return coverage.scoped
      ? 'in the listed namespaces of the readable clusters'
      : 'in the readable clusters';
  }
  return coverage.scoped ? 'in the listed namespaces' : undefined;
}

/**
 * Says how the mesh is actually split, rather than restating that ztunnel
 * exists -- the ztunnel card beside it already shows that, with counts.
 */
export function describeEnrolment(counts: EnrolmentCounts, coverage: Coverage): string {
  if (coverage.state === 'loading') return 'Checking namespaces';
  if (coverage.state === 'unreadable') {
    return 'Namespaces are not readable, so enrolment is unknown';
  }
  const { ambient, sidecar } = counts;
  const parts = [
    ambient > 0 ? `${ambient} ambient` : '',
    sidecar > 0 ? `${sidecar} sidecar` : '',
  ].filter(Boolean);
  const where = readFrom(coverage);
  if (!where) {
    if (parts.length === 0) return 'No namespace is enrolled yet';
    return `${parts.join(', ')} ${ambient + sidecar === 1 ? 'namespace' : 'namespaces'}`;
  }
  const found = parts.length === 0 ? `None enrolled ${where}` : `${parts.join(', ')} ${where}`;
  if (coverage.state !== 'partial') return found;
  return `${found}; others are not readable${coverage.pending ? ' or still loading' : ''}`;
}

/** Whether the ambient, sidecar and out-of-mesh counts are worth showing. */
export function showEnrolmentCounts(coverage: Coverage): boolean {
  // Nothing was read, so a row of zeros would be a claim.
  return coverage.state !== 'loading' && coverage.state !== 'unreadable';
}

/** Why a partial list is short: failed clusters, and pending ones if any. */
function partialReason(kind: string, coverage: Coverage): string {
  return coverage.pending
    ? `${kind} are not readable in some clusters and still loading in others`
    : `${kind} in some clusters are not readable`;
}

const SETTINGS_LIMIT = 'cluster settings limit which namespaces are listed';

/**
 * A line above the table when the rows or counts are not everything, else
 * undefined. While loading, rows from the clusters that answered already
 * show, and without it the table reads as finished.
 */
export function enrolmentNote(coverage: Coverage, listed: number): string | undefined {
  const { state, scoped } = coverage;
  if (state === 'partial') {
    const limits = scoped ? `, and ${SETTINGS_LIMIT}` : '';
    return `${partialReason('Namespaces', coverage)}${limits}, so these counts are not totals.`;
  }
  if (state === 'complete' && scoped) {
    return 'Cluster settings limit which namespaces are listed, so these counts are not totals.';
  }
  if (state === 'loading' && listed > 0) {
    return 'Namespaces in some clusters are still loading, so more may be listed.';
  }
  return undefined;
}

/** What an empty enrolment table means, given how far the Namespace list got. */
export function enrolmentEmptyText(coverage: Coverage): string {
  const { state, scoped } = coverage;
  if (state === 'loading') return 'Loading namespaces…';
  if (state === 'unreadable') {
    return 'Unknown — Namespaces are not readable, so enrolled namespaces cannot be listed.';
  }
  const which = scoped ? 'listed namespace' : 'namespace';
  if (state === 'partial') return `No ${which} in the readable clusters is labelled for Istio.`;
  return `No ${which} is labelled for Istio.`;
}

/**
 * A line above the CRD table when it lists some APIs but more may be
 * installed, else undefined. An empty table says so itself.
 */
export function crdNote(coverage: Coverage, listed: number): string | undefined {
  if (listed === 0) return undefined;
  if (coverage.state === 'partial') {
    return `${partialReason('CRDs', coverage)}, so more Istio APIs may be installed.`;
  }
  if (coverage.state === 'loading') {
    return 'CRDs in some clusters are still loading, so more may be listed.';
  }
  return undefined;
}

/** What an empty CRD table means, given how far the CRD list got. */
export function crdEmptyText(coverage: Coverage): string {
  if (coverage.state === 'loading') return 'Loading Istio CRDs…';
  if (coverage.state === 'unreadable') {
    return 'Unknown — CRDs are not readable, so installed Istio APIs cannot be listed.';
  }
  if (coverage.state === 'partial') {
    return coverage.pending
      ? 'No Istio CRDs found in the readable clusters; others are not readable or still loading.'
      : 'No Istio CRDs found in the readable clusters.';
  }
  return 'No Istio CRDs found.';
}
