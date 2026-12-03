/**
 * How a VirtualService HTTP match reads, following what istiod builds from it
 * rather than what the field names suggest.
 *
 * Kept free of Headlamp and React imports so the rules can be tested without a
 * cluster or a browser; VirtualServiceDetail.tsx renders the result.
 */
import { HttpMatchRequest } from '../resources/types';

export interface HttpMatchDisplay {
  /** Predicates the request has to meet, all of them (AND). */
  conditions: string[];
  /** Fields this summary cannot read, kept for InlineSpec so none is hidden. */
  unhandled: Record<string, unknown>;
  /** Names that do not narrow the match: its name and stats prefix. */
  metadata: string[];
  /** Fields written into the match that istiod ignores or reads differently. */
  warnings: string[];
}

/** Preserve the StringMatch operator: exact, prefix and regex have different routing behavior. */
function stringMatch(value: Record<string, string>): string | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const entries = Object.entries(value);
  if (entries.length !== 1) return undefined;
  const [operator, pattern] = entries[0];
  if (!['exact', 'prefix', 'regex'].includes(operator) || typeof pattern !== 'string') {
    return undefined;
  }
  return `${operator}: ${JSON.stringify(pattern)}`;
}

const JWT_CLAIM_PREFIX = '@request.auth.claims';

/**
 * The claim path of a `headers` or `withoutHeaders` name that istiod routes on
 * as a JWT claim, or null for a plain header. This follows ToRoutingClaim in
 * pkg/jwt/routing.go: the prefix is compared ignoring case, and must be
 * followed by `.name` or by `[name]` segments. Any other name, such as
 * `@request.auth.claimsX`, becomes a header matcher (TranslateRouteMatch).
 */
export function jwtClaimPath(name: string): string | null {
  if (name.slice(0, JWT_CLAIM_PREFIX.length).toLowerCase() !== JWT_CLAIM_PREFIX) return null;
  const rest = name.slice(JWT_CLAIM_PREFIX.length);
  if (rest.startsWith('.') && rest.length > 1) return rest.slice(1);
  if (rest.startsWith('[') && rest.endsWith(']') && rest.length > 2) return rest;
  return null;
}

/**
 * istiod turns a header StringMatch with no operator, or `regex: "*"`, into a
 * presence check rather than a value match (`canBeConvertedToPresentMatch`).
 * A JWT claim does not go through that conversion (translateMetadataMatch).
 */
function isPresenceMatch(value: unknown): boolean {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const entries = Object.entries(value);
  return (
    entries.length === 0 ||
    (entries.length === 1 && entries[0][0] === 'regex' && entries[0][1] === '*')
  );
}

/** InlineSpec omits null and empty containers, so give those values visible leaves. */
function inlineSpecValue(value: unknown): unknown {
  if (value === null) return 'null';
  if (Array.isArray(value)) {
    if (value.length === 0) return '[]';
    return value.map(inlineSpecValue);
  }
  if (value && typeof value === 'object') {
    const entries = Object.entries(value);
    if (entries.length === 0) return '{}';
    return Object.fromEntries(entries.map(([key, item]) => [key, inlineSpecValue(item)]));
  }
  return value;
}

/** Where the match is read, as far as the VirtualService says. */
export interface MatchContext {
  /** The VirtualService's top-level `gateways`; empty or omitted means `mesh`. */
  gateways?: string[];
  /**
   * A delegate VirtualService (no `hosts`): its matches are merged into the
   * root's, whose `gateways` decide which proxies read them, so its own say
   * nothing (mergeHTTPMatchRequest in pilot/pkg/model/virtualservice.go).
   */
  delegate?: boolean;
}

function isRecord(value: unknown): value is Record<string, any> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function hasLabels(labels: unknown): boolean {
  return isRecord(labels) && Object.keys(labels).length > 0;
}

/** One entry of an HTTP route's `match` list. The entries of that list are OR'd. */
export function describeHttpMatch(
  match: HttpMatchRequest,
  context: MatchContext = {}
): HttpMatchDisplay {
  if (!isRecord(match)) {
    // The CRD schema rules this out, but a page must not fail on what it cannot read.
    return {
      conditions: [],
      unhandled: { match: inlineSpecValue(match) },
      metadata: [],
      warnings: [],
    };
  }
  const conditions: string[] = [];
  const unhandled: Record<string, unknown> = {};
  const metadata: string[] = [];
  const warnings: string[] = [];
  const handled = new Set<string>();
  const preserve = (key: string, value: unknown) => {
    unhandled[key] = inlineSpecValue(value);
  };

  // Envoy's case_sensitive covers the path's exact and prefix match, not a
  // regex, so ignoreUriCase belongs on the URI condition it changes.
  const uriIgnoresCase =
    match.ignoreUriCase === true &&
    Boolean(match.uri && stringMatch(match.uri)) &&
    ('exact' in match.uri! || 'prefix' in match.uri!);

  const addStringMatch = (key: 'uri' | 'scheme' | 'method' | 'authority', label: string) => {
    const value = match[key];
    if (value === undefined) return;
    handled.add(key);
    // TranslateRouteMatch builds method, authority and scheme as header
    // matchers (`:method`, `:authority`, `:scheme`), so they get the same
    // presence conversion as headers. The URI is a path matcher and does not.
    if (key !== 'uri' && isPresenceMatch(value)) {
      conditions.push(`${label}: present`);
      return;
    }
    const rendered = stringMatch(value);
    const suffix = key === 'uri' && uriIgnoresCase ? ' (any case)' : '';
    if (rendered) conditions.push(`${label} ${rendered}${suffix}`);
    else preserve(key, value);
  };

  addStringMatch('method', 'method');
  addStringMatch('uri', 'URI');
  addStringMatch('scheme', 'scheme');
  addStringMatch('authority', 'authority');

  if (match.port !== undefined) {
    handled.add('port');
    // proto3 reads 0 as unset: TranslateRoute only checks a port that is not 0.
    if (match.port) conditions.push(`port: ${match.port}`);
  }

  /** Whether headers or withoutHeaders name a JWT claim. */
  let hasClaim = false;
  const addStringMap = (key: 'headers' | 'withoutHeaders' | 'queryParams', label: string) => {
    const values = match[key];
    if (values === undefined) return;
    handled.add(key);
    if (!values || typeof values !== 'object' || Array.isArray(values)) {
      preserve(key, values);
      return;
    }
    if (Object.keys(values).length === 0) {
      preserve(key, values);
      return;
    }
    Object.entries(values).forEach(([name, value]) => {
      // istiod matches a JWT claim route against the request's auth metadata,
      // not a header. Every other name, uri and method included, is a plain
      // header: TranslateRouteMatch builds a header matcher for it.
      const claim = key === 'queryParams' ? null : jwtClaimPath(name);
      if (claim !== null) hasClaim = true;
      const subject =
        key === 'queryParams'
          ? `${label} ${name}`
          : claim !== null
          ? `JWT claim ${claim}`
          : `header ${name}`;
      if (isPresenceMatch(value)) {
        // A claim gets no presence conversion, so its empty match is shown as written.
        if (claim !== null) {
          preserve(`${key}.${name}`, value);
          return;
        }
        conditions.push(`${subject}: ${key === 'withoutHeaders' ? 'absent' : 'present'}`);
        return;
      }
      const rendered = stringMatch(value);
      if (rendered) {
        conditions.push(`${key === 'withoutHeaders' ? 'without ' : ''}${subject} ${rendered}`);
      } else preserve(`${key}.${name}`, value);
    });
  };

  addStringMap('headers', 'header');
  addStringMap('withoutHeaders', 'without header');
  addStringMap('queryParams', 'query');

  // sourceMatchHTTP in pilot/pkg/networking/core/route/route.go: a match that
  // lists gateways is decided by them alone, and its source selectors are
  // never read. Otherwise the selectors are compared with the proxy building
  // the route: a client's sidecar for mesh, and each bound gateway's own Pods,
  // also when mesh is bound beside it.
  // Measured on Istio 1.30.1 against a sidecar's and a waypoint's routes.
  const matchListsGateways = Array.isArray(match.gateways) && match.gateways.length > 0;
  const vsGateways = context.gateways ?? [];
  const bindsMesh = !context.delegate && (vsGateways.length === 0 || vsGateways.includes('mesh'));
  const gatewayReads =
    !context.delegate && !matchListsGateways && vsGateways.some(name => name !== 'mesh');
  // Whether a waypoint serves this host is not looked up: the notes say what
  // happens at one, which holds in a cluster with no ztunnel too, and a
  // lookup that misses ztunnel would drop a true note.
  const waypointReads = bindsMesh;
  // A delegate's root may bind mesh. The notes below that hold whatever the
  // merge brings from the root are shown for a delegate too: istiod merges
  // delegates once for every proxy (mergeVirtualServices in
  // pilot/pkg/model/virtualservice_controller.go), sidecars and waypoints included.
  const meshMayRead = bindsMesh || Boolean(context.delegate);
  const hasSourceLabels = hasLabels(match.sourceLabels);
  let sourceSelector = false;
  const addSourceSelector = (label: string) => {
    if (matchListsGateways) {
      warnings.push(`${label} (not checked: this match lists gateways)`);
    } else {
      conditions.push(label);
      sourceSelector = true;
    }
  };
  if (match.sourceLabels !== undefined) {
    handled.add('sourceLabels');
    if (!hasSourceLabels) preserve('sourceLabels', match.sourceLabels);
    else {
      Object.entries(match.sourceLabels).forEach(([key, value]) => {
        addSourceSelector(`source label ${key}=${JSON.stringify(value)}`);
      });
    }
  }
  if (match.gateways !== undefined) {
    handled.add('gateways');
    if (!matchListsGateways) preserve('gateways', match.gateways);
    else conditions.push(`gateways: ${match.gateways!.join(', ')}`);
  }
  if (match.sourceNamespace !== undefined) {
    handled.add('sourceNamespace');
    // proto3 reads an empty string as unset: sourceMatchHTTP accepts any namespace.
    if (match.sourceNamespace) addSourceSelector(`source namespace: ${match.sourceNamespace}`);
  }
  if (sourceSelector && gatewayReads) {
    warnings.push("at a gateway, source selectors are compared with the gateway's own Pods");
  }
  // A waypoint serves mesh traffic in ambient mode and reads these differently
  // (waypointInboundRoute in pilot/pkg/networking/core/listener_waypoint.go):
  // it drops a match with source labels outright (istio/istio#51565), and
  // compares sourceNamespace with its own namespace, since it builds the route.
  // The drop checks the labels before the match's gateways, and a delegate's
  // labels survive the merge (mergeHTTPMatchRequest), so it holds for a
  // delegate too. Its sourceNamespace note does not: the root's match can
  // bring gateways that turn the selector off.
  if (meshMayRead && hasSourceLabels) {
    warnings.push('at a waypoint, this match is dropped: ambient does not support sourceLabels');
  } else if (waypointReads && sourceSelector && match.sourceNamespace) {
    warnings.push("at a waypoint, source namespace is the waypoint's own, not the client's");
  }
  // Validation accepts a JWT claim only on a VirtualService whose gateways
  // leave out mesh; with none, with mesh, or as a delegate (no gateways) it is
  // rejected (ValidateVirtualService, pkg/config/validation/validation.go).
  // Behind that rule: a client sidecar's outbound listener has no jwt_authn
  // filter (authn.Builder.BuildHTTP skips ListenerClassSidecarOutbound), so
  // the claim metadata is never set there.
  if (meshMayRead && hasClaim) {
    warnings.push(
      'invalid: validation allows JWT claims only on a VirtualService bound to gateways, not mesh; a client sidecar never reads them'
    );
  }
  if (match.ignoreUriCase !== undefined) {
    handled.add('ignoreUriCase');
    if (match.ignoreUriCase && !uriIgnoresCase) {
      warnings.push('ignore URI case: true (no applicable URI exact/prefix match)');
    }
  }

  if (match.name !== undefined) {
    handled.add('name');
    if (match.name) metadata.push(`match name: ${match.name}`);
  }
  if (match.statPrefix !== undefined) {
    handled.add('statPrefix');
    if (match.statPrefix) metadata.push(`stats prefix: ${match.statPrefix}`);
  }

  Object.entries(match).forEach(([key, value]) => {
    if (!handled.has(key) && value !== undefined) preserve(key, value);
  });
  return { conditions, unhandled, metadata, warnings };
}
