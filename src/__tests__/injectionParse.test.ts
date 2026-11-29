import { describe, expect, it } from 'vitest';
import {
  failedClusters,
  injectionCheck,
  InjectorState,
  namespaceInjectors,
  selectorMatches,
} from '../lib/injectionParse';
import {
  defaultTag,
  expr,
  unreadable,
  unrelated,
  withDefaultTag,
  withoutDefaultTag,
} from './injectorFixtures';

describe('selectorMatches', () => {
  it('matches everything when there is no selector', () => {
    expect(selectorMatches(undefined, {})).toBe(true);
    expect(selectorMatches({}, { a: 'b' })).toBe(true);
  });

  it('requires every matchLabels entry', () => {
    expect(selectorMatches({ matchLabels: { a: '1', b: '2' } }, { a: '1', b: '2' })).toBe(true);
    expect(selectorMatches({ matchLabels: { a: '1', b: '2' } }, { a: '1' })).toBe(false);
  });

  it.each([
    ['In', ['x'], { k: 'x' }, true],
    ['In', ['x'], { k: 'y' }, false],
    ['In', ['x'], {}, false],
    ['NotIn', ['x'], { k: 'y' }, true],
    ['NotIn', ['x'], {}, true],
    ['NotIn', ['x'], { k: 'x' }, false],
    ['Exists', undefined, { k: '' }, true],
    ['Exists', undefined, {}, false],
    ['DoesNotExist', undefined, {}, true],
    // An empty value is still a label.
    ['DoesNotExist', undefined, { k: '' }, false],
    ['Gt', ['1'], { k: '2' }, false],
  ])('%s %j against %j is %s', (operator, values, labels, expected) => {
    const selector = { matchExpressions: [expr('k', operator as string, values)] };
    expect(selectorMatches(selector, labels as Record<string, string>)).toBe(expected);
  });
});

describe('namespaceInjectors', () => {
  it('keeps the namespace webhooks and drops the per-pod and unrelated ones', () => {
    const injectors = namespaceInjectors([
      { cluster: 'kind', jsonData: defaultTag },
      { cluster: 'kind', jsonData: unrelated },
    ]);
    expect(injectors.map(i => i.webhook)).toEqual([
      'rev.namespace.sidecar-injector.istio.io',
      'namespace.sidecar-injector.istio.io',
    ]);
    expect(injectors[0]).toMatchObject({
      cluster: 'kind',
      configuration: 'istio-revision-tag-default',
    });
  });

  it('accepts the single webhook of older releases', () => {
    const legacy = {
      metadata: { name: 'istio-sidecar-injector' },
      webhooks: [{ name: 'sidecar-injector.istio.io' }],
    };
    expect(namespaceInjectors([{ jsonData: legacy }])).toHaveLength(1);
  });

  it('reads nothing from a missing list', () => {
    expect(namespaceInjectors(null)).toEqual([]);
  });
});

describe('injectionCheck', () => {
  it('leaves the labels alone until the webhooks have loaded', () => {
    expect(injectionCheck({ 'istio.io/rev': 'default' }, undefined, undefined)).toBe('unchecked');
    expect(
      injectionCheck({ 'istio.io/rev': 'default' }, undefined, { loading: true, injectors: [] })
    ).toBe('unchecked');
  });

  it('selects istio.io/rev=default and istio-injection=enabled through the default tag', () => {
    expect(injectionCheck({ 'istio.io/rev': 'default' }, undefined, withDefaultTag)).toBe(
      'selected'
    );
    expect(injectionCheck({ 'istio-injection': 'enabled' }, undefined, withDefaultTag)).toBe(
      'selected'
    );
  });

  it('selects nothing for a revision that has no webhook', () => {
    expect(injectionCheck({ 'istio.io/rev': 'canary' }, undefined, withDefaultTag)).toBe(
      'not-selected'
    );
  });

  // The case the default tag exists for: without it nothing injects
  // istio.io/rev=default, because the install's own webhooks are deactivated.
  it('selects nothing for istio.io/rev=default once the default tag is gone', () => {
    expect(injectionCheck({ 'istio.io/rev': 'default' }, undefined, withoutDefaultTag)).toBe(
      'not-selected'
    );
  });

  it('does not select istio.io/rev=default with an empty istio-injection label', () => {
    expect(
      injectionCheck(
        { 'istio.io/rev': 'default', 'istio-injection': '' },
        undefined,
        withDefaultTag
      )
    ).toBe('not-selected');
  });

  it('reports unverified when no Istio webhook could be read', () => {
    expect(injectionCheck({ 'istio.io/rev': 'default' }, undefined, unreadable)).toBe('unverified');
  });

  it('looks only at the webhooks of the namespace’s own cluster', () => {
    const state: InjectorState = {
      loading: false,
      injectors: namespaceInjectors([{ cluster: 'a', jsonData: defaultTag }]),
      unreadableClusters: ['c'],
    };
    expect(injectionCheck({ 'istio.io/rev': 'default' }, 'a', state)).toBe('selected');
    // Cluster b answered and has no Istio injector: nothing there injects.
    expect(injectionCheck({ 'istio.io/rev': 'default' }, 'b', state)).toBe('not-selected');
    // Cluster c's list failed.
    expect(injectionCheck({ 'istio.io/rev': 'default' }, 'c', state)).toBe('unverified');
  });

  // The last Istio injector was deleted and the list answered: the labelled
  // namespace gets no sidecar, which is what the warning is for.
  it('reads a list that answered with no Istio injector as not selected', () => {
    const state: InjectorState = {
      loading: false,
      injectors: namespaceInjectors([{ jsonData: unrelated }]),
    };
    expect(injectionCheck({ 'istio.io/rev': 'default' }, undefined, state)).toBe('not-selected');
  });
});

describe('failedClusters', () => {
  it('names the clusters whose list failed and ignores 404', () => {
    expect(
      failedClusters([
        { status: 403, cluster: 'a' },
        { status: 500, cluster: 'b' },
        { status: 404, cluster: 'c' },
        null,
        { status: 403, cluster: 'a' },
      ])
    ).toEqual({ clusters: ['a', 'b'], unattributed: false });
  });

  it('flags a failure that names no cluster', () => {
    expect(failedClusters([{ status: 403 }])).toEqual({ clusters: [], unattributed: true });
  });
});
