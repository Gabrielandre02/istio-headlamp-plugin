/**
 * Which namespaces Headlamp reads in a cluster, decided once for every view.
 *
 * A cluster's settings can limit the namespaces Headlamp lists: a manual list
 * (`allowedNamespaces`), a label selector (`allowedNamespacesSelector`), or
 * both. Headlamp then drops the other namespaces even from a list that names
 * them, and the list still answers in full, so a check that trusts a complete
 * list has to know about the limit.
 *
 * Headlamp's `getAllowedNamespaces` (the running Headlamp's, as the plugin
 * build leaves `lib/k8s/*` to it) gives the namespaces it lists in, the
 * selector's included once resolved. For a selector alone that has not
 * resolved or matches nothing it gives none, yet Headlamp then lists no
 * namespaced kind there, so whether a selector is set is read from the
 * settings as Headlamp stores them. Mirrors `hasAllowedNamespacesRestriction` and `makeListRequests` in
 * headlamp v0.46 frontend/src/helpers/clusterSettings.ts and
 * frontend/src/lib/k8s/api/v2/useKubeObjectList.ts.
 *
 * Kept free of Headlamp and React imports so it can be tested without a
 * browser; useReadScope.ts is the hook over it.
 */
import { clustersPending, failuresIn, ListState, listState } from './access';

/** How the settings limit the namespaces Headlamp lists in one cluster. */
export interface NamespaceLimit {
  /** A manual list or a label selector is set. */
  limited: boolean;
  /** The namespaces Headlamp lists in when `limited`; none for a selector not resolved. */
  allowed: string[];
}

export const NO_LIMIT: NamespaceLimit = { limited: false, allowed: [] };

/** Why a list is short when only the settings make it so, for "unknown — …" and "may be incomplete — …". */
export const LIMITED_BY_SETTINGS = 'cluster settings limit the namespaces listed';

/** Why istiod's namespace, and the mesh root with it, is unknown when only the settings hide it. */
export const ISTIOD_LIMITED_BY_SETTINGS = `${LIMITED_BY_SETTINGS}, and no running istiod is among them`;

/** The localStorage key Headlamp keeps a cluster's settings under. */
export const settingsKey = (cluster: string) => `cluster_settings.${cluster}`;

/**
 * The limit from what Headlamp says it lists in (`allowed`) and the cluster's
 * settings as parsed from storage.
 */
export function namespaceLimit(allowed: readonly string[], settings: unknown): NamespaceLimit {
  const s = (settings ?? {}) as { allowedNamespacesSelector?: unknown };
  const selector =
    typeof s.allowedNamespacesSelector === 'string' && s.allowedNamespacesSelector.trim() !== '';
  return {
    limited: allowed.length > 0 || selector,
    allowed: [...new Set(allowed)].sort(),
  };
}

/** Parses a stored value, or undefined when it is missing or malformed. */
function parse(raw: string | null): unknown {
  if (!raw) return undefined;
  try {
    return JSON.parse(raw);
  } catch {
    return undefined;
  }
}

/**
 * A cluster's limit, from Headlamp's `allowedFor` and the settings in `storage`
 * (localStorage in the browser).
 */
export function readNamespaceLimit(
  cluster: string,
  allowedFor: (cluster: string) => readonly string[],
  storage: Pick<Storage, 'getItem'> | undefined
): NamespaceLimit {
  if (!cluster) return NO_LIMIT;
  let settings: unknown;
  try {
    settings = storage ? parse(storage.getItem(settingsKey(cluster))) : undefined;
  } catch {
    // Storage can throw when the browser blocks it; then Headlamp reads no selector either.
  }
  return namespaceLimit(allowedFor(cluster) ?? [], settings);
}

/**
 * The limit to assume when it is not known which of `limits`' clusters a view
 * is in: limited if any is, to the namespaces every limited one allows.
 */
export function strictestLimit(limits: readonly NamespaceLimit[]): NamespaceLimit {
  const limited = limits.filter(l => l.limited);
  if (limited.length === 0) return NO_LIMIT;
  return {
    limited: true,
    allowed: limited[0].allowed.filter(ns => limited.every(l => l.allowed.includes(ns))),
  };
}

/** Whether Headlamp lists `namespace` under this limit. */
export function namespaceListed(limit: NamespaceLimit, namespace: string): boolean {
  return !limit.limited || limit.allowed.includes(namespace);
}

/** The namespaces of `namespaces` that the limit of any of `clusters` leaves out. */
export function hiddenNamespaces(
  namespaces: readonly string[],
  clusters: readonly string[],
  limitFor: (cluster: string) => NamespaceLimit
): string[] {
  return namespaces.filter(ns => clusters.some(c => !namespaceListed(limitFor(c), ns)));
}

/**
 * Each namespace of `namespaces` the settings leave out, with its cluster
 * when several are selected (a view in one cluster may carry no name), to
 * report as not read.
 */
export function hiddenScopes(
  namespaces: readonly string[],
  clusters: readonly string[],
  limitFor: (cluster: string) => NamespaceLimit
): Array<{ cluster?: string; namespace: string }> {
  return clusters.flatMap(cluster =>
    namespaces
      .filter(namespace => !namespaceListed(limitFor(cluster), namespace))
      .map(namespace => (clusters.length > 1 ? { cluster, namespace } : { namespace }))
  );
}

/**
 * The clusters Headlamp sends a list of a namespaced kind to, across the
 * cluster or in `namespaces`. It sends none to a limited cluster where no
 * namespace is left to list, so that cluster never answers and must not be
 * waited for.
 */
export function requestedClusters(
  clusters: readonly string[],
  limitFor: (cluster: string) => NamespaceLimit,
  namespaces: readonly string[] = []
): string[] {
  return clusters.filter(cluster => {
    const limit = limitFor(cluster);
    if (!limit.limited) return true;
    const asked = namespaces.length > 0 ? namespaces : limit.allowed;
    return asked.some(ns => limit.allowed.includes(ns));
  });
}

/**
 * What a list must read for its answer to hold. Every caller says which, so no
 * list is trusted without deciding it.
 */
export type ListNeeds =
  /** A kind without namespaces, which the settings do not limit (not Namespace). */
  | 'cluster-scoped'
  /** Every namespace, as for a cluster-wide list or the Namespace list itself. */
  | 'all-namespaces'
  /** These namespaces. */
  | readonly string[];

/**
 * What a list asked of a `kind` needs: every namespace it may list, which
 * Headlamp's settings can cut short. The Namespace list has no namespace of
 * its own, yet Headlamp shows only the allowed ones.
 */
export function needsOf(
  kind: { kind?: string; isNamespaced?: boolean },
  namespace?: string | string[]
): ListNeeds {
  if (kind.kind === 'Namespace') return 'all-namespaces';
  if (!kind.isNamespaced) return 'cluster-scoped';
  // An explicit '' is a namespace Headlamp asks for, and filters out under a limit.
  if (typeof namespace === 'string') return [namespace];
  return namespace && namespace.length > 0 ? namespace : 'all-namespaces';
}

/** What a list asked Headlamp for. */
export interface ListRequest {
  /**
   * A namespaced kind, which Headlamp sends only to a cluster whose settings
   * leave one of its namespaces (`makeListRequests`). The Namespace list is
   * sent to every cluster, limited or not.
   */
  namespaced: boolean;
  /**
   * The Namespace list, which Headlamp reads one name at a time where the
   * settings name namespaces, all in one request per cluster. A 404 there is
   * a named namespace that does not exist, and fails that cluster's list.
   */
  byName: boolean;
  /**
   * Headlamp checks which of the kind's apiVersions a cluster serves before
   * listing, which it does only for a kind with several (useEndpoints).
   */
  probed: boolean;
  /** The namespaces asked for, which the answer has to cover. */
  needs: ListNeeds;
}

/** The request a `useList` of `kind` in `namespace` makes. */
export function requestOf(
  kind: { kind?: string; isNamespaced?: boolean; apiVersion?: string | string[] },
  namespace?: string | string[]
): ListRequest {
  return {
    namespaced: Boolean(kind.isNamespaced),
    byName: kind.kind === 'Namespace',
    probed: Array.isArray(kind.apiVersion) && kind.apiVersion.length > 1,
    needs: needsOf(kind, namespace),
  };
}

export interface ListCoverage {
  /**
   * How far the list can be trusted: `partial` also when the settings leave
   * out a namespace it needs, since what came back is real but more exists.
   */
  state: ListState;
  /** The settings leave out a namespace the list needs, in a cluster that answered or was not asked. */
  limited: boolean;
  /** How far the fetch got, before the settings are applied. */
  fetched: ListState;
  /** A cluster the list was sent to has not answered yet. */
  pending: boolean;
  /** Selected clusters Headlamp sent no list to: they answer nothing, now or later. */
  notRequested: string[];
  /** Namespaces the cluster settings name that do not exist, which failed the Namespace list. */
  missingNamespaces: string[];
}

/**
 * How far a `useList()` result over `clusters` can be trusted. From Headlamp
 * v0.45 a namespaced list is sent to no cluster whose settings leave none of
 * its namespaces, and one sent nowhere answers with no items
 * (`emptyWhenNoRequests`), so such a cluster is not waited for. Earlier
 * releases list that cluster whole, and v0.46 is the first to keep one
 * result per cluster across its namespaces, which the loading checks here
 * read. `needs` narrows what the answer has to cover below what was asked,
 * as for one row of a cluster-wide list; narrowing too far claims too much.
 */
export function listCoverage(
  query: unknown,
  request: ListRequest,
  clusters: readonly string[],
  limitFor: (cluster: string) => NamespaceLimit,
  needs: ListNeeds = request.needs
): ListCoverage {
  const named = typeof request.needs === 'string' ? [] : [...new Set(request.needs)];
  const q = scopedTo(query, clusters);
  const results = q?.clusterResults;
  const expected = request.namespaced ? requestedClusters(clusters, limitFor, named) : clusters;
  const notRequested = clusters.filter(c => !expected.includes(c) && !(results && c in results));
  const sentTo = clusters.filter(c => !notRequested.includes(c));
  // Headlamp lists a namespaced kind one namespace at a time where it names
  // namespaces or the settings do, and keys a cluster in once one of them
  // answers with data; the entry stays loading until all have. One with no
  // entry that so far only failed in some namespaces has the others in flight.
  const failures = [q?.error, ...(q?.errors ?? [])].filter(Boolean) as Array<{
    cluster?: string;
    namespace?: string;
    status?: number;
  }>;
  const inFlight = request.namespaced
    ? sentTo.filter(cluster => {
        if (results && cluster in results) return !!results[cluster]?.isLoading;
        const limit = limitFor(cluster);
        const perNamespace = named.length
          ? named.filter(ns => namespaceListed(limit, ns))
          : limit.limited
          ? limit.allowed
          : [];
        const failed = new Set(
          failures.filter(f => f.cluster === cluster && f.namespace).map(f => f.namespace)
        );
        return failed.size > 0 && failed.size < perNamespace.length;
      })
    : [];
  // A 404 counts as an answer elsewhere (the kind is not installed), but here
  // it is a namespace the settings name that does not exist.
  const missingNamed = request.byName
    ? failures.filter(f => f.status === 404 && f.namespace && f.cluster)
    : [];
  // Headlamp checks the kind's apiVersion on the first cluster only; where
  // that fails it sends no list anywhere, so the other clusters were never
  // read (useKubeObjectList, useEndpoints). A 404 there is a kind not
  // installed in that cluster, which answers with nothing. A list that failed
  // in one cluster while another is still fetching looks the same but for
  // the fetch, which no query exists for after a failed check. Told from the
  // whole result, since the check's cluster may lie outside `clusters`.
  const whole = query as ScopedQuery;
  const wholeFailures = [whole?.error, ...(whole?.errors ?? [])].filter(Boolean) as Array<{
    cluster?: string;
    status?: number;
  }>;
  const probeFailed =
    request.probed &&
    !whole?.isFetching &&
    whole?.items?.length === 0 &&
    Object.keys(whole?.clusterResults ?? {}).length === 0 &&
    wholeFailures.length > 0;
  const probe = wholeFailures.find(f => f.cluster) ?? wholeFailures[0];
  const probed = probe?.cluster ?? sentTo[0];
  const unprobed = probeFailed ? sentTo.filter(c => c !== probed) : [];
  const listed: ListState =
    unprobed.length > 0
      ? sentTo.includes(probed) && probe?.status === 404
        ? 'partial'
        : 'unreadable'
      : inFlight.length > 0
      ? 'loading'
      : listState(q, sentTo);
  const someAnswered = !!q?.items?.length || Object.keys(results ?? {}).length > 0;
  const fetched: ListState =
    listed === 'complete' && missingNamed.length > 0
      ? someAnswered
        ? 'partial'
        : 'unreadable'
      : listed;
  // A cluster that failed is reported by `fetched` already.
  const counted = results
    ? clusters.filter(c => c in results || notRequested.includes(c))
    : clusters;
  const leavesOut = (cluster: string) =>
    needs === 'cluster-scoped'
      ? false
      : needs === 'all-namespaces'
      ? limitFor(cluster).limited
      : needs.some(ns => !namespaceListed(limitFor(cluster), ns));
  const limited = counted.some(leavesOut);
  return {
    state: limited && fetched === 'complete' ? 'partial' : fetched,
    limited,
    fetched,
    pending: unprobed.length === 0 && (inFlight.length > 0 || clustersPending(q, sentTo)),
    notRequested,
    missingNamespaces: [...new Set(missingNamed.map(f => f.namespace as string))].sort(),
  };
}

type ScopedQuery = {
  items?: unknown[] | null;
  isFetching?: boolean;
  clusterResults?: Record<string, { isLoading?: boolean } | null> | null;
  error?: unknown;
  errors?: unknown[] | null;
} | null;

/**
 * The part of a `useList()` result that comes from `clusters`, for judging a
 * list over fewer clusters than it was asked of, as one row of a list across
 * clusters. What carries no cluster name is kept, since it may come from any.
 */
function scopedTo(query: unknown, clusters: readonly string[]): ScopedQuery {
  const q = query as ScopedQuery;
  if (!q) return q;
  const inScope = (x: unknown) => {
    const cluster = (x as { cluster?: string } | null)?.cluster;
    return !cluster || clusters.includes(cluster);
  };
  return {
    // Whether a query is in flight is not told per cluster.
    isFetching: q.isFetching,
    items: q.items?.filter(inScope) ?? q.items,
    clusterResults: q.clusterResults
      ? Object.fromEntries(Object.entries(q.clusterResults).filter(([c]) => clusters.includes(c)))
      : q.clusterResults,
    error: inScope(q.error) ? q.error : null,
    errors: q.errors?.filter(inScope) ?? q.errors,
  };
}

/**
 * How far a list was read for one namespace of one cluster, as for one row
 * of a list across them: a failure there makes it unreadable, and it is
 * loading until that cluster has answered for every namespace it was asked.
 */
export function readFor(
  query: unknown,
  request: ListRequest,
  scope: { cluster?: string; namespace: string },
  clusters: readonly string[],
  limitFor: (cluster: string) => NamespaceLimit
): ListState {
  const failures = failuresIn(query, scope);
  if (failures.length > 0) return 'unreadable';
  // Another namespace's failure says nothing of this one, once it answered;
  // one with no namespace, such as a failed apiVersion check, may.
  const q = query as { error?: unknown; errors?: unknown[] | null } | null;
  const otherNamespace = (e: unknown) => {
    const { namespace } = (e ?? {}) as { namespace?: string };
    return !!namespace && namespace !== scope.namespace;
  };
  const errors = [q?.error, ...(q?.errors ?? [])].filter(e => e && !otherNamespace(e));
  const own = { ...(query as object), error: null, errors };
  const clustersOf = scope.cluster ? [scope.cluster] : clusters;
  return listCoverage(own, request, clustersOf, limitFor, [scope.namespace]).state;
}

/** Whether only the settings cut the list short, so the reason to give is them, not a failure. */
export function limitedOnlyBySettings(list: ListCoverage): boolean {
  return list.limited && list.fetched === 'complete';
}
