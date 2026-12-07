/**
 * Telling "not there" apart from "not known" in Headlamp list results.
 * Pure: no React or Headlamp imports.
 *
 * Only a list that answered says what does not exist. A refused list (403), a
 * failed one (5xx, network) and one still pending all come back empty, and
 * reading that as "no such resources" turns a gap in the data into a
 * confident wrong answer. A 404 is the exception: the CRD is not installed,
 * so "none" is true.
 */

/** True when an API error is a permission problem rather than a missing resource. */
export function isForbidden(error: unknown): boolean {
  return statusOf(error) === 403;
}

function statusOf(error: unknown): number | undefined {
  return (error as { status?: number } | null | undefined)?.status;
}

/** The cluster Headlamp tags a failed list request with, if any. */
function clusterOf(error: unknown): string | undefined {
  return (error as { cluster?: string } | null | undefined)?.cluster;
}

/**
 * - `loading`: no answer yet.
 * - `complete`: answered, so what is missing is absent. A 404 counts: the
 *   resource kind is not installed.
 * - `partial`: some scopes (clusters, namespaces) answered and others failed;
 *   what came back is real, but more may exist. An empty answer counts: a
 *   scope that answered with nothing still says what it holds. Other
 *   clusters may still be pending: see `clustersPending`.
 * - `unreadable`: no scope answered, at least one failed, and none of the
 *   clusters asked is still pending.
 */
export type ListState = 'loading' | 'complete' | 'partial' | 'unreadable';

/**
 * The state of a `useList()` result, from its `items`, its first `error` and
 * its per-cluster or per-namespace `errors`.
 *
 * `clusters`, when given, are the clusters the list was asked of. `items`
 * fills in as soon as any of them answers, so without them a list still
 * waiting on another cluster reads as complete. A cluster has answered once
 * it has an entry in `clusterResults` (it returned a list) or an error
 * carries its name (Headlamp tags a failed list request with its cluster, so
 * a 404 counts). A failed apiVersion check sends no list to any other
 * cluster, which `listCoverage` accounts for. Views and hooks read it through `useCoveredList` (useReadScope.ts), which
 * also applies the cluster settings that limit the namespaces Headlamp lists;
 * a lint rule keeps it there.
 *
 * Reads properties only. The result destructures like a tuple, but it is an
 * object with an iterator: `query[0]` and `query[1]` are undefined.
 */
export function listState(query: unknown, clusters?: readonly string[]): ListState {
  const q = query as ListQuery;
  const errors = errorsOf(q);
  const failed = errors.some(error => statusOf(error) !== 404);
  if (failed) {
    // A scope that answered with an empty list is in clusterResults too.
    const someAnswered = !!q?.items?.length || Object.keys(q?.clusterResults ?? {}).length > 0;
    if (someAnswered) return 'partial';
    // Another cluster may still answer, so nothing is settled yet.
    return clustersPending(q, clusters) ? 'loading' : 'unreadable';
  }
  const answered = q?.items !== null && q?.items !== undefined;
  if (!answered && errors.length === 0) return 'loading';
  return clustersPending(q, clusters) ? 'loading' : 'complete';
}

/**
 * True when one of `clusters` has not answered the list yet: it has no entry
 * in `clusterResults` and no error carries its name. False when that cannot
 * be told: no `clusterResults`, no clusters given, or an error that names
 * no cluster.
 *
 * With `partial`, this tells clusters still loading apart from those that
 * failed. A cluster listed one namespace at a time has an entry once one of
 * them answers, and is still loading until its `isLoading` clears.
 */
export function clustersPending(query: unknown, clusters?: readonly string[]): boolean {
  const q = query as ListQuery;
  const results = q?.clusterResults;
  if (!results || !clusters?.length) return false;
  const errors = errorsOf(q);
  if (errors.some(error => !clusterOf(error))) return false;
  // A cluster still loading some namespace is pending, even if another of
  // them already failed.
  const loading = new Set(
    Object.entries(results)
      .filter(([, result]) => (result as { isLoading?: boolean } | null)?.isLoading)
      .map(([cluster]) => cluster)
  );
  const responded = new Set([
    ...Object.keys(results),
    ...errors.map(clusterOf).filter((c): c is string => !!c),
  ]);
  return clusters.some(cluster => loading.has(cluster) || !responded.has(cluster));
}

type ListQuery =
  | {
      items?: unknown[] | null;
      error?: unknown;
      errors?: unknown[] | null;
      clusterResults?: Record<string, unknown> | null;
    }
  | null
  | undefined;

function errorsOf(q: ListQuery): unknown[] {
  return [q?.error, ...(q?.errors ?? [])].filter(Boolean);
}

/**
 * The errors of a list that concern `scope`: from its cluster and namespace,
 * or from no particular cluster or namespace. Listed a namespace at a time, a
 * list fails in one namespace while it read another in full.
 */
export function failuresIn(
  query: unknown,
  scope: { cluster?: string; namespace?: string }
): unknown[] {
  return errorsOf(query as ListQuery).filter(error => {
    const { cluster, namespace } = (error ?? {}) as { cluster?: string; namespace?: string };
    const sameCluster = !cluster || !scope.cluster || cluster === scope.cluster;
    const sameNamespace = !namespace || !scope.namespace || namespace === scope.namespace;
    return sameCluster && sameNamespace;
  });
}

/** Failures worth saying "not readable" for, rather than still loading. */
export function isIncomplete(state: ListState): boolean {
  return state === 'partial' || state === 'unreadable';
}
