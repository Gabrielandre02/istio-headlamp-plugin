/**
 * Pure analysis of Istio specs.
 *
 * Deliberately free of Headlamp and React imports: these are the rules that
 * decide what the UI claims about a resource (which enforcement layer a policy
 * needs, whether a ServiceEntry silently routes nothing), so they are the parts
 * most worth testing directly against real cluster output.
 */

import {
  AuthorizationRule,
  NetworkingWorkloadSelector,
  PolicyTargetReference,
  WorkloadSelector,
} from '../resources/types';

/* ----------------------------------- attachment ----------------------------------- */

export interface Attachable {
  selector?: WorkloadSelector;
  targetRef?: PolicyTargetReference;
  targetRefs?: PolicyTargetReference[];
}

/** Normalised list of Gateway-API style target references. */
export function normaliseTargetRefs(spec: Attachable | undefined): PolicyTargetReference[] {
  if (!spec) return [];
  if (Array.isArray(spec.targetRefs) && spec.targetRefs.length > 0) return spec.targetRefs;
  return spec.targetRef ? [spec.targetRef] : [];
}

export type AttachmentKind = 'targetRef' | 'selector' | 'namespace';

/**
 * Kinds whose `workloadSelector` is the networking API's plain `labels` map
 * rather than `selector.matchLabels`. ServiceEntry has one too, but it picks
 * the entry's endpoints, not the workloads the entry applies to.
 */
const LABELS_SELECTOR_KINDS = new Set(['Sidecar', 'EnvoyFilter']);

export interface Selectable {
  selector?: WorkloadSelector;
  workloadSelector?: NetworkingWorkloadSelector;
}

/**
 * The labels a resource of this kind selects the workloads it applies to by,
 * for the kinds whose "Applies to" is shown. DestinationRule
 * (`workloadSelector.matchLabels`) and the Istio Gateway (`selector`, a plain
 * label map) hide it and are not read here, so they come back with none.
 */
export function selectorLabelsOf(
  kind: string | undefined,
  spec: Selectable | undefined
): Record<string, string> | undefined {
  return kind && LABELS_SELECTOR_KINDS.has(kind)
    ? spec?.workloadSelector?.labels
    : spec?.selector?.matchLabels;
}

/**
 * How a resource picks the workloads it applies to. Ambient-era resources use
 * targetRefs; sidecar-era ones use a label selector; neither means the whole
 * namespace (or the whole mesh, in the root namespace).
 */
export function attachmentKind(
  spec: Attachable | undefined,
  /**
   * The labels the resource selects by, from {@link selectorLabelsOf}.
   * Required, so a kind with no selector cannot fall back to the other shape.
   */
  labels: Record<string, string> | undefined
): AttachmentKind {
  if (normaliseTargetRefs(spec).length > 0) return 'targetRef';
  if (labels && Object.keys(labels).length > 0) return 'selector';
  return 'namespace';
}

/* ------------------------------- AuthorizationPolicy ------------------------------- */

/*
 * What ztunnel can enforce, as allowlists: istiod converts a policy for
 * ztunnel by keeping these and treating every other attribute as HTTP, so a
 * field Istio adds later is L7 here too rather than silently L4.
 *
 * @see https://istio.io/latest/docs/ambient/usage/l4-policy/
 * @see istio/istio pilot/pkg/serviceregistry/ambient/authorization.go
 */

/** `to.operation` fields ztunnel enforces; hosts, methods and paths are HTTP. */
export const L4_OPERATION_FIELDS: ReadonlySet<string> = new Set(['ports', 'notPorts']);

/**
 * `from.source` fields ztunnel enforces. Request principals come from a JWT
 * and remote IP blocks from X-Forwarded-For or the proxy protocol, both HTTP.
 */
export const L4_SOURCE_FIELDS: ReadonlySet<string> = new Set([
  'principals',
  'notPrincipals',
  'namespaces',
  'notNamespaces',
  'ipBlocks',
  'notIpBlocks',
  'serviceAccounts',
  'notServiceAccounts',
]);

/** `when` keys ztunnel enforces; `remote.ip`, `request.*` and the rest are HTTP. */
export const L4_CONDITION_KEYS: ReadonlySet<string> = new Set([
  'source.ip',
  'source.namespace',
  'source.principal',
  'destination.ip',
  'destination.port',
]);

const SOURCE_NOTES: Record<string, string> = {
  requestPrincipals: ' (JWT)',
  notRequestPrincipals: ' (JWT)',
  remoteIpBlocks: ' (client IP from X-Forwarded-For)',
  notRemoteIpBlocks: ' (client IP from X-Forwarded-For)',
};

const nonEmpty = (value: unknown) => Array.isArray(value) && value.length > 0;

/**
 * Rule paths that require L7 processing, e.g.
 * `rules[0].to[0].operation.methods`. Empty means ztunnel alone can enforce the
 * policy, so no waypoint is needed.
 */
export function l7Requirements(rules: AuthorizationRule[] | undefined): string[] {
  const found: string[] = [];
  rules?.forEach((rule, ri) => {
    rule.to?.forEach((to, ti) => {
      Object.entries((to.operation ?? {}) as Record<string, unknown>).forEach(([field, value]) => {
        if (nonEmpty(value) && !L4_OPERATION_FIELDS.has(field)) {
          found.push(`rules[${ri}].to[${ti}].operation.${field}`);
        }
      });
    });
    rule.when?.forEach((cond, ci) => {
      const key = cond.key ?? '';
      if (key && !L4_CONDITION_KEYS.has(key)) {
        found.push(`rules[${ri}].when[${ci}].key = ${key}`);
      }
    });
    rule.from?.forEach((from, fi) => {
      Object.entries((from.source ?? {}) as Record<string, unknown>).forEach(([field, value]) => {
        if (nonEmpty(value) && !L4_SOURCE_FIELDS.has(field)) {
          found.push(`rules[${ri}].from[${fi}].source.${field}${SOURCE_NOTES[field] ?? ''}`);
        }
      });
    });
  });
  return found;
}

/** One rule as ztunnel ends up with it. */
export interface ZtunnelRule {
  index: number;
  /** The rule uses attributes ztunnel cannot evaluate. */
  http: boolean;
  /**
   * The rule can still match at ztunnel once those attributes are dropped. In
   * an ALLOW policy a rule with HTTP attributes is removed outright; in a DENY
   * policy it stays, and only matches if every clause kept an L4 attribute.
   */
  matches: boolean;
  /**
   * DENY: an entry keeps its L4 part and loses its L7 one, so the rule matches
   * more than written: `{ports: [8080], paths: [/admin]}` blocks all of 8080.
   */
  broadens: boolean;
  /**
   * DENY: an entry with only L7 attributes is dropped while its clause lives
   * on through other entries, so what only that entry matched gets through:
   * in `[{paths: [/admin]}, {ports: [8080]}]`, `/admin` on other ports does.
   */
  drops: boolean;
  /**
   * The rule has no `to`, `from` or `when`, so it matches every request, as
   * written and at ztunnel alike: whatever the other rules lose, a DENY policy
   * holding it blocks everything either way.
   */
  matchesAll: boolean;
}

type EntryKind = 'l4' | 'mixed' | 'l7' | 'empty';

/** What istiod keeps of one to/from entry: its L4 attributes, if any. */
function entryKind(fields: unknown, l4: ReadonlySet<string>): EntryKind {
  const set = Object.entries((fields ?? {}) as Record<string, unknown>).filter(([, v]) =>
    nonEmpty(v)
  );
  const hasL4 = set.some(([field]) => l4.has(field));
  const hasL7 = set.some(([field]) => !l4.has(field));
  if (hasL4) return hasL7 ? 'mixed' : 'l4';
  return hasL7 ? 'l7' : 'empty';
}

/**
 * How istiod hands a policy's rules to ztunnel, following `handleRule` in
 * pilot/pkg/serviceregistry/ambient/authorization.go, and how ztunnel's
 * `matches` in src/rbac.rs reads them.
 *
 * A rule is an AND of clauses: one for `to`, one for `from`, one per `when`.
 * A clause is an OR of entries, and each entry keeps only its L4 attributes.
 * An entry left empty matches nothing at ztunnel (it is skipped, not
 * match-all); a clause with no entry left voids the whole rule. A rule with no
 * clauses at all matches everything.
 */
export function ztunnelRules(
  action: string | undefined,
  rules: AuthorizationRule[] | undefined
): ZtunnelRule[] {
  return (rules ?? []).map((rule, index) => {
    const http = l7Requirements([rule]).length > 0;
    if (http && (action ?? 'ALLOW') === 'ALLOW') {
      return { index, http, matches: false, broadens: false, drops: false, matchesAll: false };
    }

    const entryClauses: EntryKind[][] = [];
    if (rule.to?.length) {
      entryClauses.push(rule.to.map(t => entryKind(t.operation, L4_OPERATION_FIELDS)));
    }
    if (rule.from?.length) {
      entryClauses.push(rule.from.map(f => entryKind(f.source, L4_SOURCE_FIELDS)));
    }
    const conditionsHold = (rule.when ?? []).every(
      cond =>
        L4_CONDITION_KEYS.has(cond.key ?? '') && (nonEmpty(cond.values) || nonEmpty(cond.notValues))
    );
    const matches =
      conditionsHold &&
      entryClauses.every(clause => clause.some(kind => kind === 'l4' || kind === 'mixed'));
    const entries = entryClauses.flat();
    return {
      index,
      http,
      matches,
      broadens: matches && entries.includes('mixed'),
      drops: matches && entries.includes('l7'),
      matchesAll: entryClauses.length === 0 && !rule.when?.length,
    };
  });
}

/**
 * One line per `to.operation`, e.g. `GET /api/*` or `DELETE /admin/*`.
 *
 * This is what makes a policy findable by the path it guards: Headlamp's table
 * search matches a column's value, so unless the paths appear in a column,
 * searching "/admin" finds nothing.
 */
export function authorizationOperations(rules: AuthorizationRule[] | undefined): string[] {
  const out: string[] = [];

  rules?.forEach(rule => {
    if (!rule.to?.length) {
      out.push('any operation');
      return;
    }
    rule.to.forEach(to => {
      const op = to.operation ?? {};
      const methods = join(op.methods, op.notMethods);
      const paths = join(op.paths, op.notPaths);
      const hosts = join(op.hosts, op.notHosts);
      const ports = join(op.ports, op.notPorts);

      const parts = [methods, paths, hosts ? `host=${hosts}` : '', ports ? `:${ports}` : ''].filter(
        Boolean
      );
      out.push(parts.length > 0 ? parts.join(' ') : 'any operation');
    });
  });

  return [...new Set(out)];
}

function join(allow?: string[], deny?: string[]): string {
  return [...(allow ?? []), ...(deny ?? []).map(v => `!${v}`)].join(',');
}

/**
 * A short, fixed-size version of {@link authorizationOperations}.
 *
 * Real ext-authz policies routinely list fifty or more paths. Printing them all
 * in a table cell makes a single row taller than the viewport, so the cell shows
 * counts while {@link authorizationOperations} keeps the full text for search.
 */
export function authorizationOperationsBrief(
  rules: AuthorizationRule[] | undefined,
  inlineLimit = 2
): string[] {
  const out: string[] = [];

  rules?.forEach(rule => {
    if (!rule.to?.length) {
      out.push('any operation');
      return;
    }
    rule.to.forEach(to => {
      const op = to.operation ?? {};
      const parts = [
        join(op.methods, op.notMethods),
        summarise(op.paths, 'path', inlineLimit),
        op.notPaths?.length ? `(${op.notPaths.length} excluded)` : '',
        summarise(op.hosts, 'host', inlineLimit),
        op.ports?.length ? `:${op.ports.join(',')}` : '',
      ].filter(Boolean);
      out.push(parts.length > 0 ? parts.join(' ') : 'any operation');
    });
  });

  return [...new Set(out)];
}

function summarise(values: string[] | undefined, noun: string, limit: number): string {
  if (!values || values.length === 0) return '';
  if (values.length <= limit) return values.join(',');
  return `${values.length} ${noun}s`;
}

/** Every string an authorization rule matches on, flattened. */
export function ruleSearchTerms(rule: AuthorizationRule): string[] {
  const out: string[] = [];
  const push = (v?: string[]) => v && out.push(...v);

  rule.from?.forEach(f => {
    const s = f.source ?? {};
    push(s.principals);
    push(s.notPrincipals);
    push(s.namespaces);
    push(s.notNamespaces);
    push(s.requestPrincipals);
    push(s.notRequestPrincipals);
    push(s.ipBlocks);
    push(s.notIpBlocks);
    push(s.remoteIpBlocks);
    push(s.notRemoteIpBlocks);
    push(s.serviceAccounts);
    push(s.notServiceAccounts);
  });
  rule.to?.forEach(t => {
    const op = t.operation ?? {};
    push(op.methods);
    push(op.notMethods);
    push(op.paths);
    push(op.notPaths);
    push(op.hosts);
    push(op.notHosts);
    push(op.ports);
    push(op.notPorts);
  });
  rule.when?.forEach(c => {
    if (c.key) out.push(c.key);
    push(c.values);
    push(c.notValues);
  });

  return out;
}

/** Does a rule mention `filter` anywhere? Case-insensitive substring match. */
export function ruleMatches(rule: AuthorizationRule, filter: string): boolean {
  if (!filter) return true;
  const needle = filter.toLowerCase();
  return ruleSearchTerms(rule).some(term => term.toLowerCase().includes(needle));
}

/* ---------------------------------- ServiceEntry ---------------------------------- */

export interface ServiceEntryLike {
  hosts?: string[];
  ports?: Array<{ number?: number; protocol?: string; name?: string }>;
  resolution?: string;
  endpoints?: unknown[];
  /** Selects Pods or WorkloadEntries in place of inline endpoints. */
  workloadSelector?: NetworkingWorkloadSelector;
}

/** `443/TLS (https)` style summaries for the list and header views. */
export function serviceEntryPortSummary(spec: ServiceEntryLike | undefined): string[] {
  return (spec?.ports ?? []).map(
    p => [p.number, p.protocol].filter(Boolean).join('/') + (p.name ? ` (${p.name})` : '')
  );
}

/**
 * What an entry's workloadSelector picks as its backends: nothing when it has
 * none, every eligible Pod and WorkloadEntry in the namespace when it has no
 * labels (measured on Istio 1.30.1, which also warns about it), or those it
 * matches. With resolution NONE the selector is ignored either way.
 */
export function serviceEntrySelector(
  spec: ServiceEntryLike | undefined
): 'none' | 'everything' | 'labels' {
  if (!spec?.workloadSelector) return 'none';
  return Object.keys(spec.workloadSelector.labels ?? {}).length > 0 ? 'labels' : 'everything';
}

/**
 * Combinations that are accepted by the API server but route nothing, or
 * route somewhere unexpected. Istio does not reject these, which is why they
 * belong on the page.
 */
export function serviceEntryWarning(spec: ServiceEntryLike | undefined): string | undefined {
  if (!spec?.hosts || spec.hosts.length === 0) {
    return 'No hosts defined; this entry matches nothing.';
  }
  const selector = serviceEntrySelector(spec);
  // NONE, the default, sends traffic to the original destination and leaves
  // the selector unused, so only the other resolutions get its backends.
  if (selector === 'everything' && (spec.resolution ?? 'NONE') !== 'NONE') {
    return 'workloadSelector has no labels, so it filters nothing: every eligible Pod and WorkloadEntry in the namespace can become an endpoint.';
  }
  // workloadSelector is the other half of STATIC: it picks up Pods and
  // WorkloadEntries by label instead of listing addresses inline. Warning on it
  // flagged a perfectly ordinary VM-onboarding config as broken.
  if (
    spec.resolution === 'STATIC' &&
    selector === 'none' &&
    (!spec.endpoints || spec.endpoints.length === 0)
  ) {
    return 'resolution is STATIC with neither endpoints nor a workloadSelector; traffic will not be routed.';
  }
  if (!spec.ports || spec.ports.length === 0) {
    return 'No ports defined; traffic to this host will not match any listener.';
  }
  return undefined;
}

/* --------------------------------- VirtualService --------------------------------- */

export interface RouteList {
  route?: Array<{ destination?: { host?: string } }>;
}

/** Every destination host referenced by any HTTP, TLS or TCP route. */
export function collectDestinationHosts(spec: {
  http?: RouteList[];
  tls?: RouteList[];
  tcp?: RouteList[];
}): string[] {
  const hosts = new Set<string>();
  [spec.http, spec.tls, spec.tcp].forEach(routes =>
    routes?.forEach(r =>
      r.route?.forEach(d => d.destination?.host && hosts.add(d.destination.host))
    )
  );
  return [...hosts];
}

/* -------------------------------- DestinationRule -------------------------------- */

export function loadBalancerName(
  lb: { simple?: string; consistentHash?: unknown } | undefined
): string | undefined {
  if (!lb) return undefined;
  if (lb.simple) return String(lb.simple);
  if (lb.consistentHash) return 'CONSISTENT_HASH';
  return undefined;
}

/* ------------------------------------ shared ------------------------------------ */

export function describeExportTo(exportTo?: string[]): string {
  if (!exportTo || exportTo.length === 0) return 'All namespaces (default)';
  return exportTo
    .map(v => (v === '.' ? '. (this namespace)' : v === '*' ? '* (all namespaces)' : v))
    .join(', ');
}
