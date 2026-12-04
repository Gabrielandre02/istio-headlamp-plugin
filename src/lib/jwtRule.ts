/**
 * How a RequestAuthentication JWT rule is summarised in its table.
 *
 * Kept free of Headlamp and React imports so it can be tested without a browser;
 * SecurityDetail.tsx renders the result. Field meanings follow JWTRule in
 * https://istio.io/latest/docs/reference/config/security/request_authentication/
 */
import { JwtRule } from '../resources/types';

/**
 * Where the token is read when no location is set: the Authorization header with
 * the Bearer scheme, then the `access_token` query parameter.
 */
export const DEFAULT_TOKEN_LOCATIONS = 'Authorization: Bearer, or param access_token (default)';

/** Where the token is read: every header, parameter and cookie the rule names. */
export function tokenLocations(rule: JwtRule): string[] {
  return [
    ...(rule.fromHeaders ?? []).map(h => `header ${h.name}${h.prefix ? ` (${h.prefix})` : ''}`),
    ...(rule.fromParams ?? []).map(p => `param ${p}`),
    ...(rule.fromCookies ?? []).map(c => `cookie ${c}`),
  ];
}

/**
 * What the upstream request gets from a verified token, besides the auth result.
 * Without `forwardOriginalToken` Envoy removes the token from the header or query
 * parameter it came in, but not from a cookie: its cookie location has no removal
 * (`JwtCookieLocation::removeJwt` in envoy source/extensions/filters/http/jwt_authn/extractor.cc).
 */
export function upstreamOutputs(rule: JwtRule): string[] {
  return [
    ...(rule.forwardOriginalToken
      ? ['original token']
      : (rule.fromCookies ?? []).map(c => `token left in cookie ${c}`)),
    ...(rule.outputPayloadToHeader ? [`payload in ${rule.outputPayloadToHeader}`] : []),
    ...(rule.outputClaimToHeaders ?? []).map(c => `claim ${c.claim} in ${c.header}`),
  ];
}

/** Shown when the upstream request gets nothing: `forwardOriginalToken` defaults to false. */
export const NO_UPSTREAM_OUTPUT = 'token removed';

/** Claims always split on spaces, whatever `spaceDelimitedClaims` says. */
const ALWAYS_SPACE_DELIMITED = ['scope', 'permission'];

/**
 * The claims an AuthorizationPolicy matches word by word: `scope` and `permission`
 * always, and those the rule adds.
 */
export function spaceDelimitedClaims(rule: JwtRule): string[] {
  const added = (rule.spaceDelimitedClaims ?? []).filter(c => !ALWAYS_SPACE_DELIMITED.includes(c));
  return [...ALWAYS_SPACE_DELIMITED, ...added];
}

/**
 * Where the signing keys come from: inline `jwks`, a `jwksUri`, or, with neither,
 * the issuer's OpenID discovery document (`GetPublicKey` in
 * pilot/pkg/model/jwks_resolver.go). The CRD allows only one of the first two.
 * The timeout applies to a fetch, so not to inline keys; istiod's default is 5s
 * (`convertToEnvoyJwtConfig`).
 */
export function jwksSource(rule: JwtRule): { source: string; notes: string[] } {
  const source = rule.jwks
    ? '(inline)'
    : rule.jwksUri
    ? rule.jwksUri
    : rule.issuer
    ? `${rule.issuer.replace(/\/+$/, '')}/.well-known/openid-configuration (discovery)`
    : '(none)';
  if (rule.jwks) return { source, notes: [] };
  return { source, notes: [`fetch timeout ${rule.timeout ?? '5s (default)'}`] };
}
