import { describe, expect, it } from 'vitest';
import {
  attachmentKind,
  authorizationOperations,
  authorizationOperationsBrief,
  collectDestinationHosts,
  describeExportTo,
  ignoredTrustDomainEffects,
  l7Requirements,
  loadBalancerName,
  normaliseTargetRefs,
  ruleMatches,
  ruleSearchTerms,
  Selectable,
  selectorLabelsOf,
  serviceEntryPortSummary,
  serviceEntrySelector,
  serviceEntryWarning,
  trustDomainSupport,
  trustDomainUse,
  unsupportedTrustDomains,
  ztunnelRules,
  ztunnelTrustDomainGaps,
} from '../lib/analyze';
import {
  ENVOYFILTER_VERSIONS,
  NETWORKING_VERSIONS,
  PROXYCONFIG_VERSIONS,
  SECURITY_VERSIONS,
} from '../resources/apiVersions';
import {
  authorizationPolicies,
  destinationRules,
  peerAuthentications,
  serviceEntries,
  virtualServices,
} from './fixtures';

const spec = (items: any[], name: string) => items.find(i => i.metadata.name === name).spec;

describe('API versions', () => {
  it('cover every version the 1.30 CRDs serve, newest first', () => {
    expect(NETWORKING_VERSIONS).toEqual([
      'networking.istio.io/v1',
      'networking.istio.io/v1beta1',
      'networking.istio.io/v1alpha3',
    ]);
    expect(SECURITY_VERSIONS).toEqual(['security.istio.io/v1', 'security.istio.io/v1beta1']);
    expect(ENVOYFILTER_VERSIONS).toEqual(['networking.istio.io/v1alpha3']);
    expect(PROXYCONFIG_VERSIONS).toEqual(['networking.istio.io/v1beta1']);
  });

  it('include the apiVersion the cluster actually stored', () => {
    expect(NETWORKING_VERSIONS).toContain(destinationRules[0].apiVersion);
    expect(SECURITY_VERSIONS).toContain(authorizationPolicies[0].apiVersion);
  });
});

describe('AuthorizationPolicy L4/L7 classification', () => {
  it('flags HTTP methods and paths as needing L7', () => {
    expect(l7Requirements(spec(authorizationPolicies, 'reviews-read-only').rules)).toEqual([
      'rules[0].to[0].operation.methods',
      'rules[0].to[0].operation.paths',
    ]);
  });

  it('flags request.headers conditions as needing L7', () => {
    const reqs = l7Requirements(spec(authorizationPolicies, 'orders-l7-unenforced').rules);
    expect(reqs).toContain('rules[0].when[0].key = request.headers[x-admin]');
    expect(reqs).toContain('rules[0].to[0].operation.methods');
  });

  it('treats source namespaces and ports as L4, which ztunnel enforces', () => {
    expect(l7Requirements(spec(authorizationPolicies, 'shop-l4').rules)).toEqual([]);
  });

  it('treats JWT requestPrincipals as needing L7', () => {
    const rules = [{ from: [{ source: { requestPrincipals: ['iss/*'] } }] }];
    expect(l7Requirements(rules)).toEqual(['rules[0].from[0].source.requestPrincipals (JWT)']);
  });

  it('does not flag an empty or absent rule list', () => {
    expect(l7Requirements(undefined)).toEqual([]);
    expect(l7Requirements([{}])).toEqual([]);
  });

  it('does not flag notPorts or ipBlocks, which ztunnel handles', () => {
    expect(
      l7Requirements([
        {
          to: [{ operation: { notPorts: ['9090'] } }],
          from: [{ source: { ipBlocks: ['10.0.0.0/8'] } }],
        },
      ])
    ).toEqual([]);
  });
});

describe('attachment', () => {
  it('reads targetRefs on an ambient-style policy', () => {
    const s = spec(authorizationPolicies, 'reviews-read-only');
    expect(attachmentKind(s, s.selector?.matchLabels)).toBe('targetRef');
    expect(normaliseTargetRefs(s)[0]).toMatchObject({ kind: 'Service', name: 'reviews' });
  });

  it('reports namespace scope when neither selector nor targetRef is set', () => {
    const l4 = spec(authorizationPolicies, 'shop-l4');
    const pa = spec(peerAuthentications, 'default');
    expect(attachmentKind(l4, l4.selector?.matchLabels)).toBe('namespace');
    expect(attachmentKind(pa, pa.selector?.matchLabels)).toBe('namespace');
  });

  it('reports selector scope for a label selector', () => {
    expect(attachmentKind({}, { app: 'reviews' })).toBe('selector');
  });

  it('treats an empty selector as namespace-wide, not selector-based', () => {
    expect(attachmentKind({}, {})).toBe('namespace');
  });

  // A Sidecar with no workloadSelector passes undefined; a stray
  // selector.matchLabels must not stand in for it.
  it('does not fall back to selector.matchLabels when given no labels', () => {
    expect(attachmentKind({ selector: { matchLabels: { app: 'x' } } }, undefined)).toBe(
      'namespace'
    );
  });

  // Which field holds the selector depends on the kind; the resource classes
  // read it through here, so this is where the shapes are tested.
  it.each([
    ['AuthorizationPolicy', { selector: { matchLabels: { app: 'x' } } }, { app: 'x' }],
    ['PeerAuthentication', { selector: { matchLabels: { app: 'x' } } }, { app: 'x' }],
    ['Sidecar', { workloadSelector: { labels: { app: 'x' } } }, { app: 'x' }],
    ['EnvoyFilter', { workloadSelector: { labels: { app: 'x' } } }, { app: 'x' }],
    // The other shape is ignored, so a stray field cannot pass for a selector.
    ['Sidecar', { selector: { matchLabels: { app: 'x' } } }, undefined],
    ['EnvoyFilter', { selector: { matchLabels: { app: 'x' } } }, undefined],
    ['AuthorizationPolicy', { workloadSelector: { labels: { app: 'x' } } }, undefined],
    // ServiceEntry's selector picks endpoints, not the workloads it applies to.
    ['ServiceEntry', { workloadSelector: { labels: { app: 'x' } } }, undefined],
    [undefined, { selector: { matchLabels: { app: 'x' } } }, { app: 'x' }],
    // Not read: both hide Applies to, and their selectors are other shapes.
    ['DestinationRule', { workloadSelector: { matchLabels: { app: 'x' } } }, undefined],
    ['Gateway', { selector: { istio: 'ingressgateway' } }, undefined],
  ])('picks the selector labels of a %s by its kind', (kind, spec, labels) => {
    // The base class hands every kind's spec over, whatever its shape.
    expect(selectorLabelsOf(kind, spec as Selectable)).toEqual(labels);
  });

  it('lets targetRefs win over labels given for another shape', () => {
    expect(attachmentKind({ targetRefs: [{ kind: 'Gateway', name: 'gw' }] }, { app: 'x' })).toBe(
      'targetRef'
    );
  });

  it('collapses a singular targetRef into the list form', () => {
    expect(normaliseTargetRefs({ targetRef: { kind: 'Gateway', name: 'wp' } })).toHaveLength(1);
    expect(
      normaliseTargetRefs({ targetRefs: [], targetRef: { kind: 'Gateway', name: 'wp' } })
    ).toHaveLength(1);
  });
});

describe('ServiceEntry', () => {
  it('summarises ports as number/protocol (name)', () => {
    expect(serviceEntryPortSummary(spec(serviceEntries, 'payments-api'))).toEqual([
      '443/TLS (https)',
      '80/HTTP (http)',
    ]);
  });

  it('accepts a well-formed DNS entry', () => {
    expect(serviceEntryWarning(spec(serviceEntries, 'payments-api'))).toBeUndefined();
  });

  it('flags STATIC resolution with no endpoints, which silently routes nothing', () => {
    expect(serviceEntryWarning(spec(serviceEntries, 'broken-static'))).toContain(
      'neither endpoints nor a workloadSelector'
    );
  });

  // A STATIC entry can pick its backends up by label instead of listing them,
  // which is the ordinary shape for onboarding VMs through WorkloadEntries.
  it('accepts STATIC resolution backed by a workloadSelector', () => {
    expect(
      serviceEntryWarning({
        hosts: ['vm.internal'],
        ports: [{ number: 8080, protocol: 'HTTP' }],
        resolution: 'STATIC',
        workloadSelector: { labels: { app: 'legacy-vm' } },
      })
    ).toBeUndefined();
  });

  // The ServiceEntry reference says workloadSelector applies only to
  // MESH_INTERNAL, but on Istio 1.30.1 a sidecar got the selected WorkloadEntry
  // as an endpoint for MESH_EXTERNAL too, as for the unset location above, so
  // the entry does route and must not be flagged.
  it.each(['MESH_INTERNAL', 'MESH_EXTERNAL'])(
    'accepts a STATIC selector with location %s',
    location => {
      // A whole ServiceEntry spec; the warning reads only some of it.
      const spec = {
        hosts: ['vm.internal'],
        ports: [{ number: 8080, protocol: 'HTTP' }],
        resolution: 'STATIC',
        location,
        workloadSelector: { labels: { app: 'legacy-vm' } },
      };
      expect(serviceEntryWarning(spec)).toBeUndefined();
    }
  );

  // A selector with no labels is not "no selector": on Istio 1.30.1 a STATIC or
  // DNS entry got every Pod with an IP and every WorkloadEntry in its namespace
  // as endpoints, and the API server warned "will be applied to all services
  // in namespace". With NONE, the default, the sidecar got an ORIGINAL_DST
  // cluster with no endpoints, so the selector does nothing there.
  it.each([{ labels: {} }, {}])(
    'flags a workloadSelector with no labels (%j) unless resolution is NONE',
    workloadSelector => {
      const entry = (resolution?: string) =>
        serviceEntryWarning({
          hosts: ['vm.internal'],
          ports: [{ number: 8080, protocol: 'HTTP' }],
          resolution,
          workloadSelector,
        });
      expect(entry('STATIC')).toContain('it filters nothing');
      expect(entry('DNS')).toContain('it filters nothing');
      expect(entry('NONE')).toBeUndefined();
      expect(entry(undefined)).toBeUndefined();
    }
  );

  it.each([
    [undefined, 'none'],
    [{}, 'none'],
    [{ workloadSelector: {} }, 'everything'],
    [{ workloadSelector: { labels: {} } }, 'everything'],
    [{ workloadSelector: { labels: { app: 'billing' } } }, 'labels'],
  ])('reads the backend selector of %j as %s', (spec, selector) => {
    expect(serviceEntrySelector(spec)).toBe(selector);
  });

  it('flags a missing host list', () => {
    expect(serviceEntryWarning({ ports: [{ number: 80 }] })).toContain('matches nothing');
  });

  it('flags a missing port list', () => {
    expect(serviceEntryWarning({ hosts: ['a.example.com'] })).toContain('No ports');
  });
});

describe('VirtualService', () => {
  it('collects destination hosts across all routes, deduplicated', () => {
    expect(collectDestinationHosts(spec(virtualServices, 'reviews'))).toEqual([
      'reviews.shop.svc.cluster.local',
    ]);
  });

  it('handles a spec with no routes', () => {
    expect(collectDestinationHosts({})).toEqual([]);
  });
});

describe('DestinationRule', () => {
  it('names a simple load balancer', () => {
    expect(loadBalancerName(spec(destinationRules, 'reviews').trafficPolicy.loadBalancer)).toBe(
      'LEAST_REQUEST'
    );
  });

  it('names a consistent-hash load balancer', () => {
    expect(loadBalancerName({ consistentHash: { httpHeaderName: 'x-user' } })).toBe(
      'CONSISTENT_HASH'
    );
  });

  it('returns undefined when unset', () => {
    expect(loadBalancerName(undefined)).toBeUndefined();
  });
});

describe('describeExportTo', () => {
  it('explains the default', () => {
    expect(describeExportTo(undefined)).toBe('All namespaces (default)');
  });

  it('expands the "." and "*" shorthands', () => {
    expect(describeExportTo(['.'])).toBe('. (this namespace)');
    expect(describeExportTo(['*'])).toBe('* (all namespaces)');
    expect(describeExportTo(['prod', '.'])).toBe('prod, . (this namespace)');
  });

  it('matches the exportTo the cluster stored', () => {
    expect(describeExportTo(spec(serviceEntries, 'payments-api').exportTo)).toBe(
      '. (this namespace)'
    );
  });
});

describe('authorizationOperations', () => {
  it('summarises method and path so the list can be searched by path', () => {
    expect(
      authorizationOperations(spec(authorizationPolicies, 'orders-l7-unenforced').rules)
    ).toEqual(['DELETE /admin/*']);
    expect(authorizationOperations(spec(authorizationPolicies, 'reviews-read-only').rules)).toEqual(
      ['GET /api/*']
    );
  });

  it('renders a port-only (L4) operation', () => {
    expect(authorizationOperations(spec(authorizationPolicies, 'shop-l4').rules)).toEqual([
      ':8080',
    ]);
  });

  it('marks negated fields with !', () => {
    expect(
      authorizationOperations([{ to: [{ operation: { notMethods: ['GET'], paths: ['/x'] } }] }])
    ).toEqual(['!GET /x']);
  });

  it('describes a rule with no "to" block', () => {
    expect(authorizationOperations([{ from: [{ source: { namespaces: ['a'] } }] }])).toEqual([
      'any operation',
    ]);
  });

  it('deduplicates identical operations', () => {
    const op = { to: [{ operation: { methods: ['GET'], paths: ['/a'] } }] };
    expect(authorizationOperations([op, op])).toEqual(['GET /a']);
  });
});

describe('authorizationOperationsBrief', () => {
  // A real ext-authz policy: 50 paths, 11 exclusions, 4 hosts. Printing them in
  // a table cell made one row taller than the viewport.
  const bigRules = [
    {
      to: [
        {
          operation: {
            hosts: ['a.example.com', 'a.example.com:8043', 'b.example.com', 'b.example.com:443'],
            notMethods: ['OPTIONS'],
            paths: Array.from({ length: 50 }, (_, i) => `/svc-${i}/*`),
            notPaths: Array.from({ length: 11 }, (_, i) => `/public-${i}/*`),
          },
        },
      ],
    },
  ];

  it('collapses long lists to counts', () => {
    expect(authorizationOperationsBrief(bigRules)).toEqual([
      '!OPTIONS 50 paths (11 excluded) 4 hosts',
    ]);
  });

  it('keeps short lists inline', () => {
    expect(
      authorizationOperationsBrief([{ to: [{ operation: { methods: ['GET'], paths: ['/a'] } }] }])
    ).toEqual(['GET /a']);
  });

  it('still lets search match every path through the full version', () => {
    const full = authorizationOperations(bigRules).join(' ');
    expect(full).toContain('/svc-49/*');
    expect(full).toContain('/public-10/*');
  });

  it('describes a rule with no "to" block', () => {
    expect(authorizationOperationsBrief([{ from: [{ source: { namespaces: ['a'] } }] }])).toEqual([
      'any operation',
    ]);
  });
});

describe('rule search', () => {
  const rule = {
    from: [
      {
        source: {
          principals: ['cluster.local/ns/shop/sa/frontend'],
          notNamespaces: ['legacy'],
          ipBlocks: ['10.0.0.0/8'],
        },
      },
    ],
    to: [{ operation: { methods: ['GET'], notPaths: ['/admin/*'], ports: ['8080'] } }],
    when: [{ key: 'request.auth.claims[iss]', values: ['https://accounts.example.com'] }],
  };

  it('collects every source, operation and condition value', () => {
    expect(ruleSearchTerms(rule)).toEqual([
      'cluster.local/ns/shop/sa/frontend',
      'legacy',
      '10.0.0.0/8',
      'GET',
      '/admin/*',
      '8080',
      'request.auth.claims[iss]',
      'https://accounts.example.com',
    ]);
  });

  it('has no terms for an empty rule', () => {
    expect(ruleSearchTerms({})).toEqual([]);
  });

  it('matches part of any term, ignoring case', () => {
    expect(ruleMatches(rule, 'frontend')).toBe(true);
    expect(ruleMatches(rule, 'get')).toBe(true);
    expect(ruleMatches(rule, 'ADMIN')).toBe(true);
    expect(ruleMatches(rule, 'claims[iss]')).toBe(true);
  });

  // An excluded value is still what the rule is about, so searching for it
  // should find the rule.
  it('matches the not* fields too', () => {
    expect(ruleMatches(rule, 'legacy')).toBe(true);
  });

  it('finds a rule by service account or trust domain', () => {
    const scoped = {
      from: [
        { source: { serviceAccounts: ['shop/frontend'] } },
        { source: { namespaces: ['ops'], notTrustDomains: ['partner.example'] } },
      ],
    };
    expect(ruleMatches(scoped, 'frontend')).toBe(true);
    expect(ruleMatches(scoped, 'partner.example')).toBe(true);
  });

  it('does not match a value the rule never mentions', () => {
    expect(ruleMatches(rule, 'POST')).toBe(false);
  });

  it('matches everything when the filter is empty', () => {
    expect(ruleMatches({}, '')).toBe(true);
  });
});

// istiod keeps an allowlist of what ztunnel enforces; everything else is HTTP (#37).
describe('L7 classification follows what istiod gives ztunnel', () => {
  it.each([
    ['remoteIpBlocks', { from: [{ source: { remoteIpBlocks: ['1.2.3.4'] } }] }],
    ['notRemoteIpBlocks', { from: [{ source: { notRemoteIpBlocks: ['1.2.3.4'] } }] }],
  ])('treats %s as L7: it comes from X-Forwarded-For', (field, rule) => {
    expect(l7Requirements([rule])).toEqual([
      `rules[0].from[0].source.${field} (client IP from X-Forwarded-For)`,
    ]);
  });

  it('treats the remote.ip condition as L7', () => {
    expect(l7Requirements([{ when: [{ key: 'remote.ip', values: ['1.2.3.4'] }] }])).toEqual([
      'rules[0].when[0].key = remote.ip',
    ]);
  });

  it('treats an attribute it does not know as L7 rather than L4', () => {
    expect(
      l7Requirements([{ when: [{ key: 'source.labels[app]', values: ['x'] }] } as any])
    ).toEqual(['rules[0].when[0].key = source.labels[app]']);
  });

  it.each([
    'source.ip',
    'source.namespace',
    'source.principal',
    'destination.ip',
    'destination.port',
  ])('keeps the %s condition L4', key => {
    expect(l7Requirements([{ when: [{ key, values: ['x'] }] }])).toEqual([]);
  });

  it('keeps service accounts L4', () => {
    expect(l7Requirements([{ from: [{ source: { serviceAccounts: ['shop/reviews'] } }] }])).toEqual(
      []
    );
  });
});

describe('trust domains at ztunnel (istiod 1.30.9, 1.31.5, 1.32.1)', () => {
  it('keeps trust domain fields and the source.trustDomain key out of L7', () => {
    expect(
      l7Requirements([
        {
          from: [{ source: { trustDomains: ['a.example'], notTrustDomains: ['b.example'] } }],
          when: [{ key: 'source.trustDomain', values: ['a.example'] }],
        },
      ])
    ).toEqual([]);
  });

  // Expected values come from a transliteration of istiod 1.30.9's
  // applyTrustDomains and handleRule, run on the same inputs.
  const td = (source: Record<string, string[]>) => ({ from: [{ source }] });
  it.each([
    ['an exact trust domain', td({ trustDomains: ['example.com'] }), []],
    ['any trust domain', td({ trustDomains: ['*'] }), []],
    ['a trailing wildcard', td({ trustDomains: ['example*'] }), []],
    [
      'a leading wildcard',
      td({ trustDomains: ['*.example.com'] }),
      ['from[0].source.trustDomains'],
    ],
    ['a wildcard inside', td({ trustDomains: ['ex*mple.com'] }), ['from[0].source.trustDomains']],
    [
      'a trailing wildcard after /',
      td({ trustDomains: ['a/b*'] }),
      ['from[0].source.trustDomains'],
    ],
    [
      'one inexpressible value among others',
      td({ trustDomains: ['example.com', '*.other'] }),
      ['from[0].source.trustDomains'],
    ],
    [
      'an exact principal in the trust domain',
      td({ principals: ['example.com/ns/a/sa/b'], trustDomains: ['example.com'] }),
      [],
    ],
    [
      'no principal in the trust domain',
      td({ principals: ['other.com/ns/a/sa/b'], trustDomains: ['example.com'] }),
      ['from[0].source.trustDomains'],
    ],
    [
      'one of several principals in the trust domain',
      td({
        principals: ['other.com/ns/a/sa/b', 'example.com/ns/a/sa/c'],
        trustDomains: ['example.com'],
      }),
      [],
    ],
    [
      'a wildcard principal',
      td({ principals: ['example.com/ns/a/*'], trustDomains: ['example.com'] }),
      ['from[0].source.trustDomains'],
    ],
    [
      'principal * next to trust domain *',
      td({ principals: ['*'], trustDomains: ['*'] }),
      ['from[0].source.trustDomains'],
    ],
    ['notTrustDomains it can express', td({ notTrustDomains: ['example.com', '*'] }), []],
    [
      'notTrustDomains with a leading wildcard',
      td({ notTrustDomains: ['*.example.com'] }),
      ['from[0].source.notTrustDomains'],
    ],
  ])('%s', (_name, rule, expected) => {
    expect(unsupportedTrustDomains(rule)).toEqual(expected);
  });

  it('checks every source and the source.trustDomain condition', () => {
    expect(
      unsupportedTrustDomains({
        from: [
          { source: { trustDomains: ['*.a'] } },
          { source: { notTrustDomains: ['b'] } },
          { source: { notTrustDomains: ['*.c'] } },
        ],
        when: [
          { key: 'source.trustDomain', values: ['x'] },
          { key: 'source.trustDomain', notValues: ['*.y'] },
          { key: 'source.namespace', values: ['*.z'] },
        ],
      })
    ).toEqual(['from[0].source.trustDomains', 'from[2].source.notTrustDomains', 'when[1]']);
  });

  it('enforces an expressible trust domain at ztunnel like any L4 field', () => {
    const rule = td({ namespaces: ['shop'], trustDomains: ['example.com'] });
    expect(ztunnelRules('ALLOW', [rule])).toMatchObject([
      { http: false, matches: true, broadens: false },
    ]);
    expect(
      ztunnelRules('DENY', [{ when: [{ key: 'source.trustDomain', values: ['example.com'] }] }])
    ).toMatchObject([{ http: false, matches: true, broadens: false }]);
  });

  it('omits an inexpressible ALLOW rule and widens a DENY one', () => {
    const rule = td({ namespaces: ['shop'], trustDomains: ['*.example.com'] });
    expect(ztunnelRules('ALLOW', [rule])).toMatchObject([{ http: false, matches: false }]);
    expect(ztunnelRules('DENY', [rule])).toMatchObject([{ matches: true, broadens: true }]);
  });

  it('says where ztunnel gets the policy and what it loses', () => {
    const rules = [td({ namespaces: ['shop'] }), td({ trustDomains: ['*.example.com'] })];
    expect(ztunnelTrustDomainGaps('ALLOW', 'selector', rules)).toEqual({
      paths: ['rules[1].from[0].source.trustDomains'],
      effect: 'omitted',
      changed: [1],
      inert: [],
    });
    expect(ztunnelTrustDomainGaps(undefined, 'namespace', rules)?.effect).toBe('omitted');
    expect(ztunnelTrustDomainGaps('DENY', 'namespace', rules)?.effect).toBe('broader');
    // ztunnel never gets a targetRef policy, nor AUDIT or CUSTOM.
    expect(ztunnelTrustDomainGaps('DENY', 'targetRef', rules)).toBeNull();
    expect(ztunnelTrustDomainGaps('AUDIT', 'namespace', rules)).toBeNull();
    expect(ztunnelTrustDomainGaps('DENY', 'namespace', [rules[0]])).toBeNull();
  });
});

describe('trust domains at ztunnel by istiod version', () => {
  it.each([
    [['1.30.9'], 'patched'],
    [['1.30.9-distroless', '1.31.5'], 'patched'],
    [['1.32.1'], 'patched'],
    [['1.33.0'], 'patched'],
    // Sidecars and waypoints read them from 1.30.2 and 1.31.0, ztunnel not yet.
    [['1.30.2'], 'unpatched'],
    [['1.30.8'], 'unpatched'],
    [['1.31.0'], 'unpatched'],
    [['1.31.4'], 'unpatched'],
    [['1.32.0'], 'unpatched'],
    [['1.32.0-rc.2'], 'unpatched'],
    // Before 1.30.2 no proxy reads them.
    [['1.30.0'], 'ignored'],
    [['1.30.1-distroless'], 'ignored'],
    [['1.29.8'], 'ignored'],
    [['1.28.3'], 'ignored'],
    [['1.30.9', '1.30.1'], 'unknown'],
    [['1.30.2', '1.30.1'], 'unknown'],
    [['latest'], 'unknown'],
    [[undefined], 'unknown'],
    [[], 'unknown'],
  ])('reads %j as %s', (tags, expected) => {
    expect(trustDomainSupport(tags as Array<string | undefined>)).toBe(expected);
  });

  it('says what an istiod that reads them for no proxy does with each use', () => {
    const tdSource = (source: Record<string, string[]>) => ({ from: [{ source }] });
    expect(
      ignoredTrustDomainEffects('ALLOW', [
        tdSource({ trustDomains: ['other.example'], namespaces: ['shop'] }),
      ])
    ).toEqual([
      "drops trustDomains and notTrustDomains and checks the source's other fields alone, so an ALLOW rule admits any trust domain",
    ]);
    expect(
      ignoredTrustDomainEffects('DENY', [
        tdSource({ notTrustDomains: ['cluster.local'], namespaces: ['legacy'] }),
        { when: [{ key: 'source.trustDomain', values: ['evil.example'] }] },
      ])
    ).toEqual([
      "drops trustDomains and notTrustDomains and checks the source's other fields alone, so a DENY rule denies whatever the trust domain",
      'drops every rule with a source.trustDomain condition, so the policy denies less than written',
    ]);
    // The 1.30.1 webhook refuses such a source; no reading of one is claimed.
    expect(ignoredTrustDomainEffects('ALLOW', [tdSource({ trustDomains: ['a.example'] })])).toEqual(
      [
        'refuses, in its validation webhook, a source that sets only trust domains; what a proxy makes of one stored anyway is unconfirmed',
      ]
    );
    expect(
      ignoredTrustDomainEffects('ALLOW', [
        { when: [{ key: 'source.trustDomain', values: ['a.example'] }] },
      ])
    ).toEqual([
      'drops every rule with a source.trustDomain condition, so the policy allows less than written',
    ]);
    expect(ignoredTrustDomainEffects('ALLOW', [null as any, { from: [null as any] }])).toEqual([]);
  });

  const tdCondition = (values: string[]) => ({
    when: [{ key: 'source.trustDomain', values }],
  });

  it('treats source.trustDomain as HTTP for an unpatched istiod', () => {
    expect(ztunnelRules('ALLOW', [tdCondition(['example.com'])], 'unpatched')).toMatchObject([
      { http: true, matches: false },
    ]);
    expect(ztunnelRules('ALLOW', [tdCondition(['example.com'])], 'patched')).toMatchObject([
      { http: false, matches: true },
    ]);
  });

  it('drops the source fields for an unpatched istiod, which widens a DENY rule', () => {
    const rule = { from: [{ source: { namespaces: ['shop'], notTrustDomains: ['a.example'] } }] };
    expect(ztunnelRules('DENY', [rule], 'unpatched')).toMatchObject([
      { http: false, matches: true, broadens: true },
    ]);
    expect(ztunnelRules('DENY', [rule], 'patched')).toMatchObject([
      { matches: true, broadens: false },
    ]);
  });

  it('says where a policy restricts trust domains', () => {
    expect(trustDomainUse([tdCondition(['a'])])).toEqual({ source: false, condition: true });
    expect(
      trustDomainUse([{ from: [{ source: { trustDomains: ['a'] } }] }, tdCondition(['b'])])
    ).toEqual({ source: true, condition: true });
    expect(trustDomainUse([{ from: [{ source: { namespaces: ['a'] } }] }])).toEqual({
      source: false,
      condition: false,
    });
  });

  // A DENY rule whose `to` keeps only paths matches nothing at ztunnel, so its
  // inexpressible trust domain cannot make it deny more.
  it('does not claim a DENY rule denies more when it matches nothing at ztunnel', () => {
    const inert = { to: [{ operation: { paths: ['/admin'] } }], ...tdCondition(['*.example.com']) };
    const live = {
      from: [{ source: { namespaces: ['shop'] } }],
      ...tdCondition(['*.example.com']),
    };
    expect(ztunnelTrustDomainGaps('DENY', 'selector', [inert, live])).toEqual({
      paths: ['rules[0].when[0]', 'rules[1].when[0]'],
      effect: 'broader',
      changed: [1],
      inert: [0],
    });
  });
});

describe('ztunnelRules', () => {
  const paths = { to: [{ operation: { paths: ['/admin'] } }] };

  it('drops an ALLOW rule with HTTP attributes entirely', () => {
    expect(ztunnelRules('ALLOW', [paths])).toMatchObject([
      { index: 0, http: true, matches: false },
    ]);
    expect(ztunnelRules(undefined, [paths])[0].matches).toBe(false);
  });

  it('keeps a DENY rule that still has an L4 part in every clause', () => {
    const rule = {
      to: [{ operation: { ports: ['8080'], paths: ['/admin'] } }],
      from: [{ source: { namespaces: ['shop'] } }],
    };
    expect(ztunnelRules('DENY', [rule])).toMatchObject([{ index: 0, http: true, matches: true }]);
  });

  it('voids a DENY rule when one clause keeps nothing', () => {
    const rule = {
      to: [{ operation: { paths: ['/admin'] } }],
      from: [{ source: { namespaces: ['shop'] } }],
    };
    expect(ztunnelRules('DENY', [rule])[0].matches).toBe(false);
  });

  it('keeps a clause when any of its entries has an L4 part', () => {
    const rule = { to: [{ operation: { paths: ['/admin'] } }, { operation: { ports: ['9090'] } }] };
    expect(ztunnelRules('DENY', [rule])[0].matches).toBe(true);
  });

  it('reads an empty rule as matching everything', () => {
    expect(ztunnelRules('DENY', [{}])).toMatchObject([
      { index: 0, http: false, matches: true, matchesAll: true },
    ]);
  });

  // Matching at ztunnel is not matching everything: a port clause still narrows it.
  it('does not read a rule with any clause as matching everything', () => {
    expect(ztunnelRules('DENY', [{ to: [{ operation: { ports: ['8080'] } }] }])[0]).toMatchObject({
      matches: true,
      matchesAll: false,
    });
    expect(
      ztunnelRules('ALLOW', [{ when: [{ key: 'source.ip', values: ['10.0.0.1'] }] }])[0]
    ).toMatchObject({ matchesAll: false });
  });

  it('needs values on an L4 condition for it to match', () => {
    expect(ztunnelRules('DENY', [{ when: [{ key: 'source.ip' }] }])[0].matches).toBe(false);
    expect(
      ztunnelRules('DENY', [{ when: [{ key: 'source.ip', notValues: ['1.1.1.1'] }] }])[0].matches
    ).toBe(true);
  });
});

describe('L7 classification of incomplete entries', () => {
  it('reads entries with no operation, source or key as nothing', () => {
    expect(l7Requirements([{ to: [{}], from: [{}], when: [{ values: ['x'] }] }] as any)).toEqual(
      []
    );
  });

  it('flags a source field it does not know as L7, without a note', () => {
    expect(l7Requirements([{ from: [{ source: { futureField: ['x'] } }] }] as any)).toEqual([
      'rules[0].from[0].source.futureField',
    ]);
  });

  it('ignores empty lists', () => {
    expect(
      l7Requirements([
        { to: [{ operation: { paths: [] } }], from: [{ source: { remoteIpBlocks: [] } }] },
      ])
    ).toEqual([]);
  });
});

describe('ztunnelRules for incomplete entries', () => {
  it('cannot match a clause whose entries carry nothing', () => {
    expect(ztunnelRules('DENY', [{ to: [{}] }] as any)[0].matches).toBe(false);
    expect(ztunnelRules('DENY', [{ from: [{}] }] as any)[0].matches).toBe(false);
    expect(ztunnelRules('DENY', [{ when: [{ values: ['x'] }] }] as any)[0].matches).toBe(false);
  });

  it('keeps the rule order in its indexes', () => {
    const rules = [{}, { to: [{ operation: { paths: ['/a'] } }] }, {}];
    expect(ztunnelRules('DENY', rules).map(r => r.index)).toEqual([0, 1, 2]);
  });

  it('returns nothing for a policy without rules', () => {
    expect(ztunnelRules('DENY', undefined)).toEqual([]);
  });
});

// An entry keeps only its L4 attributes at ztunnel; entries in a clause are OR'd.
describe('ztunnelRules per entry (measured on two ports)', () => {
  it('broadens an entry that mixes a port and a path: all of 8080 is blocked', () => {
    expect(
      ztunnelRules('DENY', [{ to: [{ operation: { ports: ['8080'], paths: ['/admin'] } }] }])[0]
    ).toMatchObject({ matches: true, broadens: true, drops: false });
  });

  it('drops a path-only entry beside a port entry: /admin on 9090 gets through', () => {
    const rule = { to: [{ operation: { paths: ['/admin'] } }, { operation: { ports: ['8080'] } }] };
    expect(ztunnelRules('DENY', [rule])[0]).toMatchObject({
      matches: true,
      broadens: false,
      drops: true,
    });
  });

  it('can do both in one rule', () => {
    const rule = {
      to: [{ operation: { ports: ['8080'], paths: ['/admin'] } }, { operation: { paths: ['/x'] } }],
    };
    expect(ztunnelRules('DENY', [rule])[0]).toMatchObject({ broadens: true, drops: true });
  });

  it('applies the same to from entries', () => {
    const rule = {
      from: [
        { source: { namespaces: ['shop'], requestPrincipals: ['*'] } },
        { source: { remoteIpBlocks: ['10.0.0.0/8'] } },
      ],
    };
    expect(ztunnelRules('DENY', [rule])[0]).toMatchObject({
      matches: true,
      broadens: true,
      drops: true,
    });
  });

  it('reports neither for a rule that cannot match', () => {
    expect(ztunnelRules('DENY', [{ to: [{ operation: { paths: ['/admin'] } }] }])[0]).toMatchObject(
      {
        matches: false,
        broadens: false,
        drops: false,
      }
    );
  });

  it('reports neither in an ALLOW policy, where the rule is removed whole', () => {
    const rule = { to: [{ operation: { paths: ['/admin'] } }, { operation: { ports: ['8080'] } }] };
    expect(ztunnelRules('ALLOW', [rule])[0]).toMatchObject({
      matches: false,
      broadens: false,
      drops: false,
    });
  });
});
