import { describe, expect, it } from 'vitest';
import {
  hiddenNamespaces,
  hiddenScopes,
  limitedOnlyBySettings,
  listCoverage,
  ListRequest,
  namespaceLimit,
  namespaceListed,
  needsOf,
  NO_LIMIT,
  readFor,
  readNamespaceLimit,
  requestedClusters,
  requestOf,
  settingsKey,
  strictestLimit,
} from '../lib/readScope';

describe('namespaceLimit', () => {
  it('is no limit without allowed namespaces or a selector', () => {
    expect(namespaceLimit([], undefined)).toEqual(NO_LIMIT);
    expect(namespaceLimit([], { allowedNamespacesSelector: '  ' })).toEqual(NO_LIMIT);
    expect(namespaceLimit([], { allowedNamespacesSelector: 3 })).toEqual(NO_LIMIT);
  });

  it('allows what Headlamp lists in', () => {
    expect(namespaceLimit(['shop', 'istio-system', 'shop'], undefined)).toEqual({
      limited: true,
      allowed: ['istio-system', 'shop'],
    });
  });

  // Headlamp lists nothing then, while its helper returns no namespace.
  it('is limited to nothing for a selector that has not resolved or matches nothing', () => {
    expect(namespaceLimit([], { allowedNamespacesSelector: 'team=a' })).toEqual({
      limited: true,
      allowed: [],
    });
  });
});

describe('readNamespaceLimit', () => {
  const storage = (items: Record<string, string>) => ({ getItem: (k: string) => items[k] ?? null });
  const allowedFor = (c: string) => (c === 'a' ? ['shop'] : []);

  it('takes the allowed namespaces from Headlamp and the selector from the settings', () => {
    const s = storage({
      [settingsKey('b')]: JSON.stringify({ allowedNamespacesSelector: 'team=b' }),
    });
    expect(readNamespaceLimit('a', allowedFor, s)).toEqual({ limited: true, allowed: ['shop'] });
    expect(readNamespaceLimit('b', allowedFor, s)).toEqual({ limited: true, allowed: [] });
    expect(readNamespaceLimit('c', allowedFor, s)).toEqual(NO_LIMIT);
  });

  it('reads malformed or unavailable storage as no selector', () => {
    expect(readNamespaceLimit('c', allowedFor, storage({ [settingsKey('c')]: '{bad' }))).toEqual(
      NO_LIMIT
    );
    expect(readNamespaceLimit('a', allowedFor, undefined)).toEqual({
      limited: true,
      allowed: ['shop'],
    });
    const throwing = {
      getItem: () => {
        throw new Error('blocked');
      },
    };
    expect(readNamespaceLimit('c', allowedFor, throwing)).toEqual(NO_LIMIT);
  });
});

describe('what a limit leaves out', () => {
  const limits: Record<string, { limited: boolean; allowed: string[] }> = {
    a: { limited: true, allowed: ['shop'] },
    b: NO_LIMIT,
    c: { limited: true, allowed: [] },
  };
  const limitFor = (c: string) => limits[c] ?? NO_LIMIT;

  it('lists every namespace without a limit, and only the allowed ones with one', () => {
    expect(namespaceListed(NO_LIMIT, 'istio-system')).toBe(true);
    expect(namespaceListed(limits.a, 'shop')).toBe(true);
    expect(namespaceListed(limits.a, 'istio-system')).toBe(false);
  });

  it('names the namespaces any selected cluster leaves out', () => {
    expect(hiddenNamespaces(['istio-system', 'shop'], ['a'], limitFor)).toEqual(['istio-system']);
    expect(hiddenNamespaces(['istio-system'], ['b'], limitFor)).toEqual([]);
    expect(hiddenNamespaces(['istio-system'], ['a', 'b'], limitFor)).toEqual(['istio-system']);
  });

  // An injector backend there was not read; one cluster's view may carry no name.
  it('names each hidden namespace, with its cluster when several are selected', () => {
    expect(hiddenScopes(['istio-system', 'shop'], ['a'], limitFor)).toEqual([
      { namespace: 'istio-system' },
    ]);
    expect(hiddenScopes(['istio-system'], ['a', 'b'], limitFor)).toEqual([
      { cluster: 'a', namespace: 'istio-system' },
    ]);
  });

  // makeListRequests sends nothing to a limited cluster with no namespace left.
  it('leaves out the clusters Headlamp sends no list to', () => {
    expect(requestedClusters(['a', 'b', 'c'], limitFor)).toEqual(['a', 'b']);
    expect(requestedClusters(['a', 'b'], limitFor, ['istio-system'])).toEqual(['b']);
    expect(requestedClusters(['a'], limitFor, ['istio-system', 'shop'])).toEqual(['a']);
  });
});

describe('listCoverage', () => {
  const limits: Record<string, { limited: boolean; allowed: string[] }> = {
    a: { limited: true, allowed: ['shop'] },
    b: NO_LIMIT,
    // A selector that matches nothing, or has not resolved yet.
    c: { limited: true, allowed: [] },
  };
  const limitFor = (c: string) => limits[c] ?? NO_LIMIT;
  const answered = (...clusters: string[]) => ({
    items: [],
    clusterResults: Object.fromEntries(clusters.map(c => [c, {}])),
  });
  const everywhere: ListRequest = {
    namespaced: true,
    byName: false,
    probed: false,
    needs: 'all-namespaces',
  };
  const inNamespaces = (...namespaces: string[]): ListRequest => ({
    namespaced: true,
    byName: false,
    probed: false,
    needs: namespaces,
  });

  it('is the list state itself when nothing is limited', () => {
    expect(listCoverage(answered('b'), everywhere, ['b'], limitFor)).toEqual({
      state: 'complete',
      limited: false,
      fetched: 'complete',
      pending: false,
      notRequested: [],
      missingNamespaces: [],
    });
  });

  // What came back is real, but the settings kept the rest from Headlamp.
  it('is partial when the settings leave out a namespace the list needs', () => {
    expect(listCoverage(answered('a'), everywhere, ['a'], limitFor)).toMatchObject({
      state: 'partial',
      limited: true,
      fetched: 'complete',
    });
    expect(listCoverage(answered('a'), inNamespaces('istio-system'), ['a'], limitFor).state).toBe(
      'partial'
    );
  });

  it('is complete when every namespace it needs is allowed', () => {
    expect(listCoverage(answered('a'), inNamespaces('shop'), ['a'], limitFor)).toMatchObject({
      state: 'complete',
      limited: false,
    });
  });

  it('is never limited for a kind without namespaces', () => {
    const crds: ListRequest = {
      namespaced: false,
      byName: false,
      probed: false,
      needs: 'cluster-scoped',
    };
    expect(listCoverage(answered('a'), crds, ['a'], limitFor).state).toBe('complete');
  });

  // makeListRequests sends nothing there, so waiting would never end.
  it('does not wait for a cluster Headlamp sends no list to', () => {
    expect(listCoverage(answered('b'), everywhere, ['b', 'c'], limitFor)).toEqual({
      state: 'partial',
      limited: true,
      fetched: 'complete',
      pending: false,
      notRequested: ['c'],
      missingNamespaces: [],
    });
  });

  // emptyWhenNoRequests: Headlamp answers a list it sent nowhere with no items.
  it('takes a list sent nowhere as answered with nothing, short of what it needs', () => {
    const sentNowhere = { items: [], clusterResults: {} };
    expect(listCoverage(sentNowhere, inNamespaces('istio-system'), ['a'], limitFor)).toMatchObject({
      state: 'partial',
      limited: true,
      notRequested: ['a'],
    });
  });

  // allowedNamespaceListQuery: the Namespace list goes out under any limit.
  it('waits for the Namespace list in a cluster limited to nothing', () => {
    const namespaces: ListRequest = {
      namespaced: false,
      byName: true,
      probed: false,
      needs: 'all-namespaces',
    };
    expect(
      listCoverage({ items: null, clusterResults: {} }, namespaces, ['c'], limitFor)
    ).toMatchObject({ state: 'loading', notRequested: [] });
  });

  it('counts a cluster that answered after all as asked', () => {
    expect(listCoverage(answered('b', 'c'), everywhere, ['b', 'c'], limitFor)).toMatchObject({
      state: 'partial',
      limited: true,
      notRequested: [],
    });
  });

  // Listed a namespace at a time, a cluster has no result until one answers.
  it('waits for the namespaces still in flight after one failed', () => {
    const twoNamespaces = (c: string) =>
      c === 'a' ? { limited: true, allowed: ['x', 'y'] } : NO_LIMIT;
    const refused = (namespace: string) => ({ status: 403, cluster: 'a', namespace });
    const oneFailed = { items: null, errors: [refused('x')], clusterResults: {} };
    expect(listCoverage(oneFailed, everywhere, ['a'], twoNamespaces)).toMatchObject({
      state: 'loading',
      pending: true,
    });
    const bothFailed = { items: null, errors: [refused('x'), refused('y')], clusterResults: {} };
    expect(listCoverage(bothFailed, everywhere, ['a'], twoNamespaces).state).toBe('unreadable');
  });

  // Keyed in by x's data, the cluster stays loading until z answers too, so
  // y's failure does not settle it, whichever arrived first.
  it('waits for a namespace still loading in a cluster that already answered', () => {
    const threeNamespaces = (c: string) =>
      c === 'a' ? { limited: true, allowed: ['x', 'y', 'z'] } : NO_LIMIT;
    const yFailed = (isLoading: boolean) => ({
      items: [{}],
      errors: [{ status: 403, cluster: 'a', namespace: 'y' }],
      clusterResults: { a: { isLoading } },
    });
    expect(listCoverage(yFailed(true), everywhere, ['a'], threeNamespaces)).toMatchObject({
      state: 'loading',
      pending: true,
    });
    expect(listCoverage(yFailed(false), everywhere, ['a'], threeNamespaces).state).toBe('partial');
  });

  it('counts a namespace asked for twice once', () => {
    const oneNamespace = (c: string) => (c === 'a' ? { limited: true, allowed: ['x'] } : NO_LIMIT);
    const failed = {
      items: null,
      errors: [{ status: 403, cluster: 'a', namespace: 'x' }],
      clusterResults: {},
    };
    expect(listCoverage(failed, inNamespaces('x', 'x'), ['a'], oneNamespace).state).toBe(
      'unreadable'
    );
  });

  // allowedNamespaceListQuery fetches each named namespace in one Promise.all,
  // so one that does not exist fails the whole cluster's list with a 404.
  it('does not take a Namespace list a missing name failed as complete', () => {
    const namespaces: ListRequest = {
      namespaced: false,
      byName: true,
      probed: false,
      needs: 'all-namespaces',
    };
    const missing = { status: 404, cluster: 'a', namespace: 'gone' };
    expect(
      listCoverage(
        { items: null, errors: [missing], clusterResults: {} },
        namespaces,
        ['a'],
        limitFor
      )
    ).toMatchObject({ state: 'unreadable', fetched: 'unreadable', missingNamespaces: ['gone'] });
    const bAnswered = { items: [{}], errors: [missing], clusterResults: { b: {} } };
    const list = listCoverage(bAnswered, namespaces, ['a', 'b'], limitFor);
    expect(list.state).toBe('partial');
    expect(limitedOnlyBySettings(list)).toBe(false);
    // Elsewhere a 404 is a kind that is not installed, which answers with nothing.
    const notInstalled = {
      items: null,
      errors: [{ ...missing, namespace: 'shop' }],
      clusterResults: {},
    };
    expect(listCoverage(notInstalled, inNamespaces('shop'), ['a'], limitFor).state).toBe(
      'complete'
    );
  });

  // One row of a list across clusters is judged by its own cluster's answer.
  it("does not count another cluster's failure against a cluster that answered", () => {
    const unlimited = () => NO_LIMIT;
    const bRefused = {
      items: [{ cluster: 'a' }],
      errors: [{ status: 403, cluster: 'b' }],
      clusterResults: { a: {} },
    };
    expect(listCoverage(bRefused, everywhere, ['a'], unlimited).state).toBe('complete');
    expect(listCoverage(bRefused, everywhere, ['b'], unlimited).state).toBe('unreadable');
    expect(listCoverage(bRefused, everywhere, ['a', 'b'], unlimited).state).toBe('partial');
  });

  // The apiVersion check runs on the first cluster only; failing, it sends no
  // list anywhere (useKubeObjectList v0.46), so the others are not waited for.
  it('does not wait for clusters a failed apiVersion check sent nothing to', () => {
    const unlimited = () => NO_LIMIT;
    const probedKind: ListRequest = { ...everywhere, probed: true };
    const probe = (status: number) => ({
      items: [],
      errors: [{ status, cluster: 'a' }],
      clusterResults: {},
      isFetching: false,
    });
    expect(listCoverage(probe(404), probedKind, ['a', 'b'], unlimited)).toMatchObject({
      state: 'partial',
      pending: false,
    });
    expect(listCoverage(probe(403), probedKind, ['a', 'b'], unlimited).state).toBe('unreadable');
    // With one cluster, a 404 there is a kind not installed: nothing to list.
    expect(listCoverage(probe(404), probedKind, ['a'], unlimited).state).toBe('complete');
  });

  // A row of one cluster: the check failed in another, which sent no list here.
  it('tells a row the failed check left unread from one still loading', () => {
    const unlimited = () => NO_LIMIT;
    const probedKind: ListRequest = { ...everywhere, probed: true };
    const probeInA = {
      items: [],
      errors: [{ status: 404, cluster: 'a' }],
      clusterResults: {},
      isFetching: false,
    };
    expect(listCoverage(probeInA, probedKind, ['b'], unlimited)).toMatchObject({
      state: 'unreadable',
      pending: false,
    });
    expect(listCoverage(probeInA, probedKind, ['a'], unlimited).state).toBe('complete');
  });

  // The same shape while b's list is still in flight, or for a kind with one
  // apiVersion, which Headlamp never checks.
  it('waits for a cluster still fetching after another failed', () => {
    const unlimited = () => NO_LIMIT;
    const aRefused = { items: [], errors: [{ status: 403, cluster: 'a' }], clusterResults: {} };
    expect(
      listCoverage(
        { ...aRefused, isFetching: true },
        { ...everywhere, probed: true },
        ['a', 'b'],
        unlimited
      )
    ).toMatchObject({ state: 'loading', pending: true });
    expect(listCoverage(aRefused, everywhere, ['a', 'b'], unlimited).state).toBe('loading');
  });

  it('waits for a cluster the list was sent to', () => {
    expect(listCoverage(answered('b'), everywhere, ['a', 'b'], limitFor)).toMatchObject({
      state: 'loading',
      pending: true,
    });
  });

  // One row of a cluster-wide list needs only some namespaces.
  it('narrows what the answer must cover without changing where it was sent', () => {
    expect(listCoverage(answered('a'), everywhere, ['a'], limitFor, ['shop'])).toMatchObject({
      state: 'complete',
      limited: false,
      notRequested: [],
    });
  });

  // A failed list says so already; its settings do not change that.
  it('leaves a failure as it is', () => {
    const failed = { items: null, errors: [{ status: 403, cluster: 'a' }], clusterResults: {} };
    expect(listCoverage(failed, everywhere, ['a'], limitFor)).toMatchObject({
      state: 'unreadable',
      fetched: 'unreadable',
    });
  });

  it('blames the settings only when nothing failed', () => {
    const failed = {
      items: [],
      errors: [{ status: 403, cluster: 'b' }],
      clusterResults: { a: {} },
    };
    const list = listCoverage(failed, everywhere, ['a', 'b'], limitFor);
    expect(list).toMatchObject({ state: 'partial', limited: true });
    expect(limitedOnlyBySettings(list)).toBe(false);
    expect(limitedOnlyBySettings(listCoverage(answered('a'), everywhere, ['a'], limitFor))).toBe(
      true
    );
  });
});

describe('needsOf', () => {
  const pod = { kind: 'Pod', isNamespaced: true };

  it('needs every namespace for a list across the cluster', () => {
    expect(needsOf(pod)).toBe('all-namespaces');
    expect(needsOf(pod, [])).toBe('all-namespaces');
  });

  // A label like use-waypoint-namespace: "" makes a list ask for ''.
  it("keeps an explicit '' as the namespace it asks for", () => {
    expect(needsOf(pod, '')).toEqual(['']);
    expect(requestOf(pod, '')).toEqual({
      namespaced: true,
      byName: false,
      probed: false,
      needs: [''],
    });
    expect(requestOf({ kind: 'Namespace', isNamespaced: false })).toEqual({
      namespaced: false,
      byName: true,
      probed: false,
      needs: 'all-namespaces',
    });
  });

  it('needs the namespaces it names', () => {
    expect(needsOf(pod, 'shop')).toEqual(['shop']);
    expect(needsOf(pod, ['shop', 'istio-system'])).toEqual(['shop', 'istio-system']);
  });

  it('needs nothing the settings limit for a kind without namespaces', () => {
    expect(needsOf({ kind: 'CustomResourceDefinition', isNamespaced: false })).toBe(
      'cluster-scoped'
    );
  });

  // Namespace has no namespace, yet Headlamp lists only the allowed ones.
  it('needs every namespace for the Namespace list', () => {
    expect(needsOf({ kind: 'Namespace', isNamespaced: false })).toBe('all-namespaces');
  });
});

describe('strictestLimit', () => {
  it('is no limit when no cluster is limited', () => {
    expect(strictestLimit([NO_LIMIT, NO_LIMIT])).toEqual(NO_LIMIT);
    expect(strictestLimit([])).toEqual(NO_LIMIT);
  });

  it('allows only what every limited cluster allows', () => {
    expect(
      strictestLimit([
        { limited: true, allowed: ['shop', 'web'] },
        NO_LIMIT,
        { limited: true, allowed: ['web', 'api'] },
      ])
    ).toEqual({ limited: true, allowed: ['web'] });
  });
});

// One row of a list across clusters and namespaces, as the workload Mesh column reads it.
describe('readFor', () => {
  const pods: ListRequest = {
    namespaced: true,
    byName: false,
    probed: false,
    needs: 'all-namespaces',
  };
  // b lists shop and web one at a time; web refused, shop still in flight.
  const limitFor = (c: string) =>
    c === 'b' ? { limited: true, allowed: ['shop', 'web'] } : NO_LIMIT;
  const query = {
    items: [{ cluster: 'a' }],
    errors: [{ status: 403, cluster: 'b', namespace: 'web' }],
    clusterResults: { a: {} },
  };

  it('judges a row by its own cluster and namespace', () => {
    expect(readFor(query, pods, { cluster: 'a', namespace: 'shop' }, ['a', 'b'], limitFor)).toBe(
      'complete'
    );
    expect(readFor(query, pods, { cluster: 'b', namespace: 'web' }, ['a', 'b'], limitFor)).toBe(
      'unreadable'
    );
    // b has not answered for shop yet.
    expect(readFor(query, pods, { cluster: 'b', namespace: 'shop' }, ['a', 'b'], limitFor)).toBe(
      'loading'
    );
  });

  // shop answered with no Pods and web was refused: shop's row is read.
  it("does not carry another namespace's failure into a row once it answered", () => {
    const settled = {
      items: [],
      errors: [{ status: 403, cluster: 'b', namespace: 'web' }],
      clusterResults: { b: { isLoading: false } },
    };
    expect(readFor(settled, pods, { cluster: 'b', namespace: 'shop' }, ['b'], limitFor)).toBe(
      'complete'
    );
  });

  // The apiVersion check failed in a: b was never listed, so its row is unread.
  it("keeps another cluster's failed apiVersion check", () => {
    const probed: ListRequest = { ...pods, probed: true };
    const probeInA = { items: [], errors: [{ status: 404, cluster: 'a' }], clusterResults: {} };
    expect(
      readFor(probeInA, probed, { cluster: 'b', namespace: 'shop' }, ['a', 'b'], () => NO_LIMIT)
    ).toBe('unreadable');
  });
});
