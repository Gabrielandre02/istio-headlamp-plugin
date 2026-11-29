import { describe, expect, it } from 'vitest';
import { isForbidden, listState } from '../lib/access';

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

  it('tolerates a missing query', () => {
    expect(listState(undefined)).toBe('loading');
    expect(listState(null)).toBe('loading');
  });
});
