import { describe, expect, it } from 'vitest';
import { clustersPending, failuresIn, isForbidden, listState } from '../lib/access';

/**
 * A `useList()` result as Headlamp returns it: an object with `items`, `error`
 * and `errors` that also destructures as `[items, error]`. Indexing it like an
 * array does not work, so the helpers must not rely on that.
 */
const query = (items: unknown[] | null, error: unknown, errors?: unknown[]) => ({
  items,
  error,
  errors,
  *[Symbol.iterator]() {
    yield items;
    yield error;
  },
});

const forbidden = { status: 403 };
const notFound = { status: 404 };
const serverError = { status: 500 };

describe('isForbidden', () => {
  it.each([
    [forbidden, true],
    [notFound, false],
    [serverError, false],
    [null, false],
    [undefined, false],
    ['403', false],
  ])('%j is forbidden: %s', (error, expected) => {
    expect(isForbidden(error)).toBe(expected);
  });
});

describe('listState', () => {
  it('is loading until the list answers', () => {
    expect(listState(query(null, null))).toBe('loading');
    expect(listState(query(null, null, []))).toBe('loading');
  });

  it('is complete when the list answered, empty or not', () => {
    expect(listState(query([], null, []))).toBe('complete');
    expect(listState(query([{}], null))).toBe('complete');
  });

  // A CRD that is not installed: "none" is the right answer, not "unknown".
  it('reads a missing CRD as a complete, empty answer', () => {
    expect(listState(query(null, notFound, [notFound]))).toBe('complete');
  });

  it.each([
    ['refused', forbidden],
    ['failed', serverError],
  ])('is unreadable when a %s list returned nothing', (_label, error) => {
    expect(listState(query(null, error, [error]))).toBe('unreadable');
    expect(listState(query([], error))).toBe('unreadable');
  });

  // The tuple holds only the first failure, so a 404 there can hide a 403
  // from another namespace or cluster.
  it('finds a failure among the per-scope errors', () => {
    expect(listState(query([], notFound, [notFound, forbidden]))).toBe('unreadable');
  });

  it('is partial when some scopes answered and others failed', () => {
    expect(listState(query([{}], null, [forbidden]))).toBe('partial');
  });

  describe('with the clusters it was asked of', () => {
    // Headlamp keys clusterResults by the clusters that answered.
    const answeredBy = (items: unknown[] | null, clusters: string[], errors: unknown[] = []) => ({
      ...query(items, errors[0] ?? null, errors),
      clusterResults: Object.fromEntries(clusters.map(c => [c, { items }])),
    });

    it('waits for every cluster before calling the list complete', () => {
      expect(listState(answeredBy([{}], ['a']), ['a', 'b'])).toBe('loading');
      expect(listState(answeredBy([], ['a']), ['a', 'b'])).toBe('loading');
      expect(listState(answeredBy([{}], ['a', 'b']), ['a', 'b'])).toBe('complete');
    });

    it('is complete for one cluster that answered', () => {
      expect(listState(answeredBy([], ['a']), ['a'])).toBe('complete');
    });

    it('still reports a failure first', () => {
      expect(listState(answeredBy([{}], ['a'], [forbidden]), ['a', 'b'])).toBe('partial');
    });

    // a answered with nothing, b refused: what a holds is known.
    it('is partial when the cluster that answered had nothing', () => {
      expect(listState(answeredBy([], ['a'], [forbidden]), ['a', 'b'])).toBe('partial');
      expect(listState(answeredBy([], [], [forbidden]), ['a', 'b'])).toBe('unreadable');
    });

    // A cluster without the CRD answers 404 and never shows up in
    // clusterResults; Headlamp names it on the error instead.
    it('counts a cluster that answered 404 by the cluster on its error', () => {
      const missingInB = { ...notFound, cluster: 'b' };
      expect(listState(answeredBy([{}], ['a'], [missingInB]), ['a', 'b'])).toBe('complete');
      expect(listState(answeredBy([], [], [missingInB]), ['a', 'b'])).toBe('loading');
      expect(
        listState(answeredBy([], [], [{ ...notFound, cluster: 'a' }, missingInB]), ['a', 'b'])
      ).toBe('complete');
    });

    // No list request is sent after the apiVersion probe fails, so there is
    // nothing left to wait for.
    it('does not wait after a 404 from the apiVersion probe', () => {
      expect(listState(answeredBy([], [], [notFound]), ['a', 'b'])).toBe('complete');
    });

    it('ignores the clusters when the result has no clusterResults', () => {
      expect(listState(query([{}], null), ['a', 'b'])).toBe('complete');
    });

    // b refused, c not answered yet: c may still answer.
    it('does not call a list unreadable while another cluster is pending', () => {
      const refusedInB = { ...forbidden, cluster: 'b' };
      expect(listState(answeredBy([], [], [refusedInB]), ['b', 'c'])).toBe('loading');
      expect(listState(answeredBy([], [], [refusedInB]), ['b'])).toBe('unreadable');
    });
  });

  describe('clustersPending', () => {
    const answeredBy = (clusters: string[], errors: unknown[] = []) => ({
      ...query([], errors[0] ?? null, errors),
      clusterResults: Object.fromEntries(clusters.map(c => [c, { items: [] }])),
    });
    const refusedInB = { ...forbidden, cluster: 'b' };

    // a answered, b refused, c pending: partial, and c is still loading.
    it('tells a cluster still loading apart from one that failed', () => {
      expect(clustersPending(answeredBy(['a'], [refusedInB]), ['a', 'b', 'c'])).toBe(true);
      expect(clustersPending(answeredBy(['a'], [refusedInB]), ['a', 'b'])).toBe(false);
      expect(listState(answeredBy(['a'], [refusedInB]), ['a', 'b', 'c'])).toBe('partial');
    });

    // Headlamp lists a limited cluster one namespace at a time and keys it in
    // as soon as one of them answers.
    it('waits for a cluster whose other namespaces are still loading', () => {
      const someAnswered = { items: [], clusterResults: { a: { items: [], isLoading: true } } };
      expect(clustersPending(someAnswered, ['a'])).toBe(true);
      expect(listState(someAnswered, ['a'])).toBe('loading');
    });

    it('waits for a cluster still loading one namespace after another failed', () => {
      const refusedInA = { ...forbidden, cluster: 'a' };
      const mixed = {
        ...query([], refusedInA, [refusedInA]),
        clusterResults: { a: { items: [], isLoading: true } },
      };
      expect(clustersPending(mixed, ['a'])).toBe(true);
    });

    it('cannot tell without clusterResults, clusters, or after the probe failed', () => {
      expect(clustersPending(query([{}], null), ['a', 'b'])).toBe(false);
      expect(clustersPending(answeredBy(['a']), [])).toBe(false);
      expect(clustersPending(answeredBy([], [forbidden]), ['a', 'b'])).toBe(false);
    });
  });

  it('tolerates a missing query', () => {
    expect(listState(undefined)).toBe('loading');
    expect(listState(null)).toBe('loading');
  });
});

describe('failuresIn', () => {
  const query = {
    errors: [
      { status: 403, cluster: 'a', namespace: 'web' },
      { status: 500, cluster: 'b', namespace: 'shop' },
    ],
  };

  // Listed a namespace at a time, a failure in web says nothing of shop.
  it('keeps the failures of the scope, and those of no particular one', () => {
    expect(failuresIn(query, { cluster: 'a', namespace: 'shop' })).toEqual([]);
    expect(failuresIn(query, { cluster: 'a', namespace: 'web' })).toHaveLength(1);
    expect(failuresIn(query, { namespace: 'shop' })).toHaveLength(1);
    expect(
      failuresIn({ error: { status: 403 } }, { cluster: 'a', namespace: 'shop' })
    ).toHaveLength(1);
  });
});
