/**
 * Istio host string parsing.
 *
 * Istio accepts several shorthand forms for the same service, and a detail view
 * is only useful if it can turn them back into a link to the real object:
 *
 *   reviews                              -> Service in the current namespace
 *   reviews.prod                         -> Service `reviews` in namespace `prod` (DNS only, see below)
 *   reviews.prod.svc.cluster.local       -> the same, fully qualified
 *   prod/reviews.prod.svc.cluster.local  -> namespace-scoped form used by Sidecar egress
 *   *.example.com                        -> external wildcard, not a cluster Service
 *
 * `reviews.prod` reaches the Service through Kubernetes DNS, so it still gets a
 * link, but Istio does not expand it: only a host with no dot is qualified with
 * the rule's namespace. Whether a rule applies is decided by
 * `hostMatchesService`, which follows Istio.
 */

export interface ParsedHost {
  /** The original string, unchanged. */
  raw: string;
  /** Namespace scope prefix from the `ns/host` form, if present. */
  scope?: string;
  /** Service name, when the host resolves to an in-cluster Service. */
  serviceName?: string;
  /** Namespace of that Service. */
  namespace?: string;
  /** True for `*` or any `*.`-prefixed host. */
  isWildcard: boolean;
  /** True when this looks like an in-cluster Service rather than an external DNS name. */
  isClusterLocal: boolean;
}

const CLUSTER_SUFFIX = '.svc.cluster.local';

export function parseHost(raw: string, defaultNamespace?: string): ParsedHost {
  const result: ParsedHost = { raw, isWildcard: false, isClusterLocal: false };
  if (!raw) return result;

  let host = raw;

  // `ns/host` form (Sidecar egress hosts, exportTo-style references).
  const slash = host.indexOf('/');
  if (slash >= 0) {
    result.scope = host.slice(0, slash);
    host = host.slice(slash + 1);
  }

  if (host === '*' || host.startsWith('*.')) {
    result.isWildcard = true;
    return result;
  }

  if (host.endsWith(CLUSTER_SUFFIX)) {
    const [name, namespace] = host.slice(0, -CLUSTER_SUFFIX.length).split('.');
    if (name && namespace) {
      result.serviceName = name;
      result.namespace = namespace;
      result.isClusterLocal = true;
    }
    return result;
  }

  const parts = host.split('.');
  if (parts.length === 1) {
    // Short name: resolved against the resource's own namespace.
    result.serviceName = parts[0];
    result.namespace = defaultNamespace;
    result.isClusterLocal = Boolean(defaultNamespace);
    return result;
  }

  if (parts.length === 2) {
    // `name.namespace` -- ambiguous with a 2-label external domain, so only
    // treat it as cluster-local when the suffix is not a known public TLD-ish
    // token. Being conservative here is better than producing dead links.
    result.serviceName = parts[0];
    result.namespace = parts[1];
    result.isClusterLocal = !looksLikePublicDomain(host);
    return result;
  }

  // Three or more labels without the cluster suffix: treat as external DNS.
  return result;
}

const COMMON_TLDS = new Set([
  'com',
  'net',
  'org',
  'io',
  'dev',
  'co',
  'ai',
  'app',
  'cloud',
  'kr',
  'jp',
  'us',
  'eu',
  'me',
  'info',
  'biz',
  'gov',
  'edu',
  'xyz',
]);

function looksLikePublicDomain(host: string): boolean {
  const last = host.split('.').pop() ?? '';
  return COMMON_TLDS.has(last.toLowerCase());
}

/**
 * The hostname Istio reads a rule's host as. Like `ResolveShortnameToFQDN` in
 * pilot, only a host without a dot is qualified with the rule's namespace;
 * anything dotted, `reviews.prod` included, is taken literally.
 */
function istioHostname(host: string, hostNamespace?: string): string | undefined {
  if (host.includes('.')) return host;
  return hostNamespace ? serviceFqdn(host, hostNamespace) : undefined;
}

/**
 * Whether a DestinationRule/VirtualService/ServiceEntry host targets the given
 * Service, as Istio resolves it. `reviews.prod` does not: Istio keeps it as the
 * literal name `reviews.prod`, which is not the Service's hostname.
 */
export function hostMatchesService(
  host: string,
  serviceName: string,
  serviceNamespace: string,
  hostNamespace?: string
): boolean {
  if (!host) return false;
  if (host === '*') return true;

  const parsed = parseHost(host, hostNamespace);
  if (!scopeMatches(parsed.scope, serviceNamespace, hostNamespace)) return false;

  if (parsed.isWildcard) {
    const suffix = parsed.raw.replace(/^[^/]*\//, '').slice(1); // drop scope and leading '*'
    return `${serviceName}.${serviceNamespace}${CLUSTER_SUFFIX}`.endsWith(suffix);
  }
  const hostname = istioHostname(parsed.raw.replace(/^[^/]*\//, ''), hostNamespace);
  return hostname === serviceFqdn(serviceName, serviceNamespace);
}

/**
 * The `ns/` prefix of a Sidecar egress host restricts which namespace the host
 * may resolve in, so it has to be honoured rather than stripped: without this,
 * `prod/*` matched Services in every namespace.
 *
 * `*` is any namespace and `.` is the namespace of the resource declaring the
 * host, which are the two forms Istio gives special meaning.
 */
function scopeMatches(
  scope: string | undefined,
  serviceNamespace: string,
  hostNamespace?: string
): boolean {
  if (!scope || scope === '*') return true;
  if (scope === '.') return serviceNamespace === hostNamespace;
  return scope === serviceNamespace;
}

/** Canonical `name.namespace.svc.cluster.local` for a Service. */
export function serviceFqdn(name: string, namespace: string): string {
  return `${name}.${namespace}${CLUSTER_SUFFIX}`;
}
