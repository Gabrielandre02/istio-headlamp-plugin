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

/**
 * `useList` options for one cluster. Without them a list reads every cluster
 * selected in the URL, and the same names there belong to other meshes.
 */
export function clusterScope(cluster?: string): { cluster?: string } {
  return cluster ? { cluster } : {};
}

/** True when an API error is a permission problem rather than a missing resource. */
export function isForbidden(error: unknown): boolean {
  return statusOf(error) === 403;
}

function statusOf(error: unknown): number | undefined {
  return (error as { status?: number } | null | undefined)?.status;
}

/**
 * - `loading`: no answer yet.
 * - `complete`: answered, so what is missing is absent. A 404 counts: the
 *   resource kind is not installed.
 * - `partial`: some scopes (clusters, namespaces) answered and others failed;
 *   what came back is real, but more may exist.
 * - `unreadable`: nothing came back and at least one scope failed.
 */
export type ListState = 'loading' | 'complete' | 'partial' | 'unreadable';

/**
 * The state of a `useList()` result, from its `items`, its first `error` and
 * its per-cluster or per-namespace `errors`.
 *
 * Reads properties only. The result destructures like a tuple, but it is an
 * object with an iterator: `query[0]` and `query[1]` are undefined.
 */
export function listState(query: unknown): ListState {
  const q = query as
    | { items?: unknown[] | null; error?: unknown; errors?: unknown[] | null }
    | null
    | undefined;
  const errors = [q?.error, ...(q?.errors ?? [])].filter(Boolean);
  const failed = errors.some(error => statusOf(error) !== 404);
  if (failed) return q?.items?.length ? 'partial' : 'unreadable';
  const answered = q?.items !== null && q?.items !== undefined;
  if (!answered && errors.length === 0) return 'loading';
  return 'complete';
}

/** Failures worth saying "not readable" for, rather than still loading. */
export function isIncomplete(state: ListState): boolean {
  return state === 'partial' || state === 'unreadable';
}
