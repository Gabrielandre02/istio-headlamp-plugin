import { describe, expect, it } from 'vitest';
import { hostMatchesService, parseHost, serviceFqdn } from '../lib/host';

// Service prod/reviews throughout.
const matches = (host: string, hostNamespace?: string) =>
  hostMatchesService(host, 'reviews', 'prod', hostNamespace);

describe('hostMatchesService', () => {
  it('qualifies a short name with the namespace of the rule', () => {
    expect(matches('reviews', 'prod')).toBe(true);
    expect(matches('reviews', 'shop')).toBe(false);
  });

  it('does not guess a namespace for a short name when the rule has none', () => {
    expect(matches('reviews')).toBe(false);
  });

  it('matches the fully qualified name from any namespace', () => {
    expect(matches('reviews.prod.svc.cluster.local', 'prod')).toBe(true);
    expect(matches('reviews.prod.svc.cluster.local', 'shop')).toBe(true);
    expect(matches('reviews.shop.svc.cluster.local', 'prod')).toBe(false);
  });

  // Istio expands only a host with no dot, so `reviews.prod` stays the literal
  // name `reviews.prod`, which is not the Service's hostname (#29).
  it.each([
    ['reviews.prod', 'prod'],
    ['reviews.prod', 'shop'],
    ['reviews.prod.svc', 'prod'],
    ['prod/reviews.prod', 'prod'],
  ])('does not count %s (rule in %s) as attached', (host, hostNamespace) => {
    expect(matches(host, hostNamespace)).toBe(false);
  });

  it('leaves external names unmatched', () => {
    expect(matches('payments.example.com', 'prod')).toBe(false);
    expect(matches('reviews.com', 'prod')).toBe(false);
  });

  it.each([
    ['*', true],
    ['*.svc.cluster.local', true],
    ['*.prod.svc.cluster.local', true],
    ['*.shop.svc.cluster.local', false],
    ['*.example.com', false],
  ])('reads wildcard %s as a suffix match: %s', (host, expected) => {
    expect(matches(host, 'shop')).toBe(expected);
  });

  it.each([
    ['prod/reviews.prod.svc.cluster.local', 'shop', true],
    ['shop/reviews.prod.svc.cluster.local', 'shop', false],
    ['*/reviews.prod.svc.cluster.local', 'shop', true],
    ['./*', 'prod', true],
    ['./*', 'shop', false],
    ['./reviews', 'prod', true],
    ['prod/*', 'shop', true],
    ['shop/*', 'shop', false],
  ])('honours the namespace scope of %s (declared in %s): %s', (host, hostNamespace, expected) => {
    expect(matches(host, hostNamespace)).toBe(expected);
  });

  it('matches nothing for an empty host', () => {
    expect(matches('', 'prod')).toBe(false);
  });
});

describe('parseHost', () => {
  // The link follows Kubernetes DNS, where `reviews.prod` does reach the
  // Service, even though Istio does not attach a rule written that way.
  it('still links name.namespace to the Service for display', () => {
    expect(parseHost('reviews.prod', 'shop')).toMatchObject({
      serviceName: 'reviews',
      namespace: 'prod',
      isClusterLocal: true,
    });
  });

  it('reads a short name against the default namespace', () => {
    expect(parseHost('reviews', 'prod')).toMatchObject({
      serviceName: 'reviews',
      namespace: 'prod',
      isClusterLocal: true,
    });
  });

  it('reads a fully qualified name and the scope prefix', () => {
    expect(parseHost('prod/reviews.prod.svc.cluster.local')).toMatchObject({
      scope: 'prod',
      serviceName: 'reviews',
      namespace: 'prod',
      isClusterLocal: true,
    });
  });

  it('treats a public-looking or longer name as external', () => {
    expect(parseHost('payments.example.com').isClusterLocal).toBe(false);
    expect(parseHost('reviews.com').isClusterLocal).toBe(false);
  });

  it('flags wildcards', () => {
    expect(parseHost('*').isWildcard).toBe(true);
    expect(parseHost('prod/*.example.com')).toMatchObject({ scope: 'prod', isWildcard: true });
  });
});

describe('serviceFqdn', () => {
  it('builds the cluster-local name', () => {
    expect(serviceFqdn('reviews', 'prod')).toBe('reviews.prod.svc.cluster.local');
  });
});
