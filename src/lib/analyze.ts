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

/**
 * Trust domain attributes. They are never HTTP, but which proxies enforce them
 * depends on the istiod version ({@link trustDomainSupport}):
 *  - before 1.30.2 (and 1.31.0), istiod reads them for no proxy: the sidecar and
 *    waypoint model (`New` in pilot/pkg/security/authz/model/model.go) has no
 *    case for them;
 *  - before 1.30.9, 1.31.5 and 1.32.1, istiod leaves the source fields out of
 *    what it sends ztunnel, which then ignores them, and treats
 *    `source.trustDomain` as an HTTP key
 *    (https://github.com/istio/istio/security/advisories/GHSA-2crx-44xc-8wq7);
 *  - from those versions, istiod turns them into principal matches, for the
 *    shapes {@link unsupportedTrustDomains} lists as expressible.
 * They count as L4 here, as on a patched istiod, and the AuthorizationPolicy
 * page says what an older one does with them.
 */
export const TRUST_DOMAIN_SOURCE_FIELDS: ReadonlySet<string> = new Set([
  'trustDomains',
  'notTrustDomains',
]);
export const TRUST_DOMAIN_CONDITION_KEY = 'source.trustDomain';

/**
 * Which proxies istiod hands trust domains to:
 *  - `patched` (1.30.9, 1.31.5, 1.32.1 and later): every proxy, ztunnel included
 *    (GHSA-2crx-44xc-8wq7);
 *  - `unpatched` (1.30.2 to 1.30.8, 1.31.0 to 1.31.4, 1.32.0): sidecars and
 *    waypoints, but not ztunnel;
 *  - `ignored` (before 1.30.2): none. Measured on Istio 1.30.1 at a sidecar:
 *    `trustDomains` and `notTrustDomains` vanish from the RBAC filter, leaving
 *    the source's other fields, and a rule with a `source.trustDomain`
 *    condition is skipped as "unknown attribute" (`authzmodel.New` fails and
 *    the builder moves on), in ALLOW and DENY policies alike;
 *  - `unknown` when an istiod image tag cannot be read or the istiods disagree.
 */
export type TrustDomainSupport = 'patched' | 'unpatched' | 'ignored' | 'unknown';

const FIRST_PATCHED: Record<number, number> = { 30: 9, 31: 5, 32: 1 };

function tagSupport(tag: string | undefined): TrustDomainSupport {
  const m = tag?.match(/^v?(\d+)\.(\d+)\.(\d+)/);
  if (!m) return 'unknown';
  const [major, minor, patch] = [Number(m[1]), Number(m[2]), Number(m[3])];
  if (major !== 1) return major > 1 ? 'patched' : 'ignored';
  if (minor > 32) return 'patched';
  // The sidecar and waypoint model reads trust domains from 1.30.2 and 1.31.0.
  if (minor < 30 || (minor === 30 && patch < 2)) return 'ignored';
  return patch >= FIRST_PATCHED[minor] ? 'patched' : 'unpatched';
}

/** One verdict for the image tags of every istiod in the cluster. */
export function trustDomainSupport(tags: Array<string | undefined>): TrustDomainSupport {
  if (tags.length === 0) return 'unknown';
  const verdicts = new Set(tags.map(tagSupport));
  return verdicts.size === 1 ? [...verdicts][0] : 'unknown';
}

/** Paths of the `source.trustDomain` conditions, as {@link l7Requirements} writes them. */
export function trustDomainConditionPaths(rules: AuthorizationRule[] | undefined): string[] {
  return (rules ?? []).flatMap((rule, ri) =>
    (rule?.when ?? []).flatMap((cond, ci) =>
      cond?.key === TRUST_DOMAIN_CONDITION_KEY
        ? [`rules[${ri}].when[${ci}].key = ${TRUST_DOMAIN_CONDITION_KEY}`]
        : []
    )
  );
}

/** Where the rules restrict the peer's trust domain: in a source, a condition, or both. */
export function trustDomainUse(rules: AuthorizationRule[] | undefined): {
  source: boolean;
  condition: boolean;
} {
  return {
    source: (rules ?? []).some(rule =>
      (rule?.from ?? []).some(f => hasTrustDomainFields(f?.source))
    ),
    condition: trustDomainConditionPaths(rules).length > 0,
  };
}

/** Whether any rule restricts the peer's trust domain, in a source or a condition. */
export function usesTrustDomains(rules: AuthorizationRule[] | undefined): boolean {
  const use = trustDomainUse(rules);
  return use.source || use.condition;
}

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
      if (key && !L4_CONDITION_KEYS.has(key) && key !== TRUST_DOMAIN_CONDITION_KEY) {
        found.push(`rules[${ri}].when[${ci}].key = ${key}`);
      }
    });
    rule.from?.forEach((from, fi) => {
      Object.entries((from.source ?? {}) as Record<string, unknown>).forEach(([field, value]) => {
        if (
          nonEmpty(value) &&
          !L4_SOURCE_FIELDS.has(field) &&
          !TRUST_DOMAIN_SOURCE_FIELDS.has(field)
        ) {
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

const L4_SOURCE_AND_TRUST_DOMAIN: ReadonlySet<string> = new Set([
  ...L4_SOURCE_FIELDS,
  ...TRUST_DOMAIN_SOURCE_FIELDS,
]);

/**
 * Whether a patched istiod can turn a trust domain into a principal match
 * (`trustDomainsToPrincipalMatches`): `*`, an exact trust domain, or one
 * trailing wildcard in a value without `/`.
 */
function expressibleTrustDomain(td: string): boolean {
  if (td === '*') return true;
  const trailing = td.endsWith('*');
  if ((trailing ? td.slice(0, -1) : td).includes('*')) return false;
  return !(trailing && td.includes('/'));
}

/** The principal prefix a trust domain becomes, or `*` for any identity. */
function trustDomainPrefix(td: string): string {
  if (td === '*') return '*';
  return td.endsWith('*') ? td.slice(0, -1) : `${td}/`;
}

const isExactPrincipal = (p: string) => p !== '*' && !p.startsWith('*') && !p.endsWith('*');

const strings = (value: unknown): string[] =>
  Array.isArray(value) ? value.filter((v): v is string => typeof v === 'string') : [];

/**
 * Paths of the trust domain restrictions in `rule` that a patched istiod cannot
 * send ztunnel as written (`applyTrustDomains` and `handleRule` in
 * pilot/pkg/serviceregistry/ambient/authorization.go, 1.30.9): a value it
 * cannot express, or `trustDomains` next to `principals` unless every principal
 * is exact and one of them is in one of the trust domains. Trust domain aliases
 * are not read here.
 */
export function unsupportedTrustDomains(rule: AuthorizationRule): string[] {
  const found: string[] = [];
  rule.from?.forEach((from, fi) => {
    const source = (from?.source ?? {}) as Record<string, unknown>;
    const path = `from[${fi}].source`;
    const tds = strings(source.trustDomains);
    if (tds.length) {
      const principals = strings(source.principals);
      const ok =
        tds.every(expressibleTrustDomain) &&
        (principals.length === 0 ||
          (principals.every(isExactPrincipal) &&
            principals.some(p =>
              tds.some(td => trustDomainPrefix(td) === '*' || p.startsWith(trustDomainPrefix(td)))
            )));
      if (!ok) found.push(`${path}.trustDomains`);
    }
    if (!strings(source.notTrustDomains).every(expressibleTrustDomain)) {
      found.push(`${path}.notTrustDomains`);
    }
  });
  rule.when?.forEach((cond, ci) => {
    if (cond?.key !== TRUST_DOMAIN_CONDITION_KEY) return;
    const values = [...strings(cond.values), ...strings(cond.notValues)];
    if (!values.every(expressibleTrustDomain)) found.push(`when[${ci}]`);
  });
  return found;
}

/**
 * The trust domain restrictions a patched istiod cannot hand ztunnel as written,
 * and the rules that changes there: an ALLOW policy loses them, and a DENY
 * policy's rules match more, unless the rule matches nothing at ztunnel anyway
 * (`inert`, say a `to` clause with only paths). Null when ztunnel never gets the
 * policy (a targetRef, or an action other than ALLOW and DENY) or nothing is
 * affected.
 */
export function ztunnelTrustDomainGaps(
  action: string | undefined,
  attachment: 'targetRef' | 'selector' | 'namespace',
  rules: AuthorizationRule[] | undefined
): { paths: string[]; effect: 'omitted' | 'broader'; changed: number[]; inert: number[] } | null {
  const act = action ?? 'ALLOW';
  if (attachment === 'targetRef' || (act !== 'ALLOW' && act !== 'DENY')) return null;
  const list = rules ?? [];
  const affected = list.flatMap((rule, i) => (unsupportedTrustDomains(rule).length ? [i] : []));
  if (!affected.length) return null;
  const paths = affected.flatMap(i =>
    unsupportedTrustDomains(list[i]).map(path => `rules[${i}].${path}`)
  );
  if (act === 'ALLOW') return { paths, effect: 'omitted', changed: affected, inert: [] };
  const verdicts = ztunnelRules('DENY', list);
  return {
    paths,
    effect: 'broader',
    changed: affected.filter(i => verdicts[i].matches),
    inert: affected.filter(i => !verdicts[i].matches),
  };
}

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
  rules: AuthorizationRule[] | undefined,
  /**
   * How istiod hands trust domains to ztunnel. An `unpatched` one leaves the
   * source fields out and sends `source.trustDomain` as an HTTP attribute.
   */
  support: 'patched' | 'unpatched' = 'patched'
): ZtunnelRule[] {
  const patched = support === 'patched';
  return (rules ?? []).map((rule, index) => {
    const http =
      l7Requirements([rule]).length > 0 ||
      (!patched && trustDomainConditionPaths([rule]).length > 0);
    // A trust domain restriction a patched istiod cannot express: it omits the
    // rule from an ALLOW policy, and in a DENY policy replaces or drops it,
    // which only widens what the rule matches. An unpatched one drops the
    // source fields outright, which widens the rule the same way.
    const widened = patched
      ? unsupportedTrustDomains(rule).length > 0
      : (rule.from ?? []).some(f => hasTrustDomainFields(f?.source));
    if ((http || (patched && widened)) && (action ?? 'ALLOW') === 'ALLOW') {
      return { index, http, matches: false, broadens: false, drops: false, matchesAll: false };
    }

    const entryClauses: EntryKind[][] = [];
    if (rule.to?.length) {
      entryClauses.push(rule.to.map(t => entryKind(t.operation, L4_OPERATION_FIELDS)));
    }
    if (rule.from?.length) {
      entryClauses.push(
        rule.from.map(f =>
          patched
            ? entryKind(f.source, L4_SOURCE_AND_TRUST_DOMAIN)
            : entryKind(withoutTrustDomains(f.source), L4_SOURCE_FIELDS)
        )
      );
    }
    const conditionsHold = (rule.when ?? []).every(
      cond =>
        (L4_CONDITION_KEYS.has(cond.key ?? '') ||
          (patched && cond.key === TRUST_DOMAIN_CONDITION_KEY)) &&
        (nonEmpty(cond.values) || nonEmpty(cond.notValues))
    );
    const matches =
      conditionsHold &&
      entryClauses.every(clause => clause.some(kind => kind === 'l4' || kind === 'mixed'));
    const entries = entryClauses.flat();
    return {
      index,
      http,
      matches,
      broadens: matches && (entries.includes('mixed') || widened),
      drops: matches && entries.includes('l7'),
      matchesAll: entryClauses.length === 0 && !rule.when?.length,
    };
  });
}

function hasTrustDomainFields(source: unknown): boolean {
  const s = (source ?? {}) as Record<string, unknown>;
  return [...TRUST_DOMAIN_SOURCE_FIELDS].some(field => nonEmpty(s[field]));
}

/** A source as an unpatched istiod sends it to ztunnel: without trust domains. */
function withoutTrustDomains(source: unknown): Record<string, unknown> {
  return Object.fromEntries(
    Object.entries((source ?? {}) as Record<string, unknown>).filter(
      ([field]) => !TRUST_DOMAIN_SOURCE_FIELDS.has(field)
    )
  );
}

/**
 * What an istiod that reads trust domains for no proxy (`ignored` in
 * {@link TrustDomainSupport}) does with the policy, one clause per way the
 * rules use them. Measured on Istio 1.30.1 at a sidecar: the source fields
 * vanish and the source's other fields still apply, and a rule with a
 * `source.trustDomain` condition is skipped ("unknown attribute"). ztunnel,
 * which gets neither, does the same
 * (https://github.com/istio/istio/security/advisories/GHSA-2crx-44xc-8wq7).
 * A source that sets only trust domains is refused by that version's
 * validation webhook; one stored without it is not described, as no proxy's
 * reading of it was measured.
 */
export function ignoredTrustDomainEffects(
  action: string | undefined,
  rules: AuthorizationRule[] | undefined
): string[] {
  const sources = (rules ?? [])
    .flatMap(rule => rule?.from ?? [])
    .map(f => f?.source)
    .filter(hasTrustDomainFields);
  const alone = sources.filter(source =>
    Object.values(withoutTrustDomains(source)).every(value => !nonEmpty(value))
  );
  return [
    sources.length > alone.length &&
      `drops trustDomains and notTrustDomains and checks the source's other fields alone, so ${
        action === 'DENY'
          ? 'a DENY rule denies whatever the trust domain'
          : 'an ALLOW rule admits any trust domain'
      }`,
    alone.length > 0 &&
      'refuses, in its validation webhook, a source that sets only trust domains; what a proxy makes of one stored anyway is unconfirmed',
    trustDomainConditionPaths(rules).length > 0 &&
      `drops every rule with a source.trustDomain condition, so the policy ${
        action === 'DENY' ? 'denies' : 'allows'
      } less than written`,
  ].filter((effect): effect is string => Boolean(effect));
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
    push(s.trustDomains);
    push(s.notTrustDomains);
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
