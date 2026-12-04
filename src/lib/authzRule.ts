/**
 * How the fields of an AuthorizationPolicy rule are shown, one labelled line each.
 *
 * Kept free of Headlamp and React imports so it can be tested without a browser;
 * RuleCells.tsx renders the result.
 */

export interface RuleField {
  key: string;
  label: string;
  negated: boolean;
}

/** `principals` and `notPrincipals` -> two fields with one label, the second negated. */
function pairs(entries: [key: string, label: string][]): RuleField[] {
  return entries.flatMap(([key, label]) => [
    { key, label, negated: false },
    { key: `not${key[0].toUpperCase()}${key.slice(1)}`, label, negated: true },
  ]);
}

/**
 * The fields of `Source`
 * (https://istio.io/latest/docs/reference/config/security/authorization-policy/#Source).
 * `principals` are peer identities (`cluster.local/ns/<ns>/sa/<sa>`), while
 * `serviceAccounts` name the Kubernetes service account (`<ns>/<sa>`).
 */
export const SOURCE_FIELDS = pairs([
  ['principals', 'principal'],
  ['namespaces', 'namespace'],
  ['serviceAccounts', 'service account'],
  ['requestPrincipals', 'JWT subject'],
  ['ipBlocks', 'IP block'],
  ['remoteIpBlocks', 'remote IP'],
  ['trustDomains', 'trust domain'],
]);

/**
 * Where the trust domain fields are not enforced, by Istio version: istiod
 * before 1.30.2 reads them for no proxy (the sidecar and waypoint model in
 * pilot/pkg/security/authz/model/model.go has no case for them until 1.30.2 and
 * 1.31.0), and ztunnel enforces them only from 1.30.9, 1.31.5 and 1.32.1
 * (https://github.com/istio/istio/security/advisories/GHSA-2crx-44xc-8wq7).
 */
export const TRUST_DOMAIN_NOTE =
  'trust domains: ignored by Istio before 1.30.2, and by ztunnel before 1.30.9, 1.31.5 and 1.32.1';

/**
 * Before 1.30.2 istiod drops a rule with `source.trustDomain` for every proxy
 * ("unknown attribute", measured on Istio 1.30.1). ztunnel reads it only from
 * 1.30.9, 1.31.5 and 1.32.1; before, istiod sends it as an HTTP attribute, so
 * ztunnel omits an ALLOW rule with it and never matches a DENY rule with it.
 */
export const TRUST_DOMAIN_CONDITION_NOTE =
  'a rule with this key is dropped by Istio before 1.30.2, and by ztunnel before 1.30.9, 1.31.5 and 1.32.1';

/** Whether a source sets `trustDomains` or `notTrustDomains`. */
export function hasTrustDomains(source: Record<string, unknown> | undefined): boolean {
  return ['trustDomains', 'notTrustDomains'].some(key => {
    const value = source?.[key];
    return Array.isArray(value) && value.length > 0;
  });
}

/** The fields of `Operation`. */
export const OPERATION_FIELDS = pairs([
  ['methods', 'method'],
  ['paths', 'path'],
  ['hosts', 'host'],
  ['ports', 'port'],
]);

/**
 * The fields of `block` that the labelled lines do not show: a field a later
 * Istio adds, or a known one whose value is not a list. They are shown as written
 * rather than dropped, so nothing in the spec goes unseen.
 */
export function unknownFields(
  block: Record<string, unknown> | undefined,
  fields: RuleField[]
): Record<string, unknown> {
  const known = new Set(fields.map(f => f.key));
  return Object.fromEntries(
    Object.entries(block ?? {}).filter(
      ([key, value]) => value !== undefined && (!known.has(key) || !Array.isArray(value))
    )
  );
}

/** Whether a `source` or `operation` sets nothing, which matches any request. */
export function isEmptyBlock(block: Record<string, unknown> | undefined): boolean {
  return Object.values(block ?? {}).every(
    value => value === undefined || (Array.isArray(value) && value.length === 0)
  );
}
