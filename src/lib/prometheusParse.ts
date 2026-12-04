/**
 * The Prometheus-compatible service Istio metrics are read from, through the API
 * server's service proxy.
 *
 * Kept free of Headlamp and React imports so it can be tested without a cluster;
 * the hook in ./prometheus.ts wires it to the API.
 *
 * Which one, for a cluster: the address this plugin's settings give it, and only that
 * one; without it, the address the Headlamp Prometheus plugin has for the cluster, then
 * a short list of well-known services. A candidate is used only once a query shows it
 * has Istio metrics.
 */

import { BYTES } from './trafficQuery';

export interface PrometheusEndpoint {
  namespace: string;
  service: string;
  /** Empty for the Service's first port. */
  port: string;
  /** Path before `/api/v1`, empty or starting with `/`, e.g. `/select/0/prometheus`. */
  path: string;
}

/** Where an endpoint comes from, as the info tooltip says it. */
export type EndpointOrigin = 'setting' | 'prometheus-plugin' | 'detected';

export interface Candidate {
  endpoint: PrometheusEndpoint;
  origin: EndpointOrigin;
}

/** `namespace/service:port/path` -> endpoint; null when it is not an address. */
export function parseAddress(address: unknown): PrometheusEndpoint | null {
  if (typeof address !== 'string') return null;
  const m = address.trim().match(/^([a-z0-9-]+)\/([a-z0-9-]+):([a-z0-9-]+)(\/\S*)?$/);
  if (!m) return null;
  const path = (m[4] ?? '').replace(/\/+$/, '');
  return { namespace: m[1], service: m[2], port: m[3], path };
}

/** A row of the settings: the Prometheus of one or more clusters. */
export interface ClusterPrometheus {
  clusters: string[];
  address: string;
}

/** The address set for a cluster: an endpoint, or an address that is not one. */
export type Setting = { endpoint: PrometheusEndpoint } | { invalid: string };

/**
 * The address set for `cluster`: the first row naming it with a valid address, else the
 * first with an address that is not one (the map says so rather than look elsewhere),
 * else none.
 */
export function settingFor(rows: unknown, cluster: string): Setting | null {
  if (!Array.isArray(rows)) return null;
  const own = rows.filter(r => Array.isArray(r?.clusters) && r.clusters.includes(cluster));
  for (const row of own) {
    const endpoint = parseAddress(row.address);
    if (endpoint) return { endpoint };
  }
  const bad = own.find(r => typeof r.address === 'string' && r.address.trim());
  return bad ? { invalid: bad.address.trim() } : null;
}

/**
 * The Headlamp Prometheus plugin keeps `{ autoDetect, address, subPath }` per cluster,
 * the address as `namespace/service` or `namespace/service:port`. Only a fixed address
 * counts: when it detects by itself, the well-known services below are looked up.
 */
export function fromPrometheusPlugin(conf: unknown): PrometheusEndpoint | null {
  const c = conf as { autoDetect?: boolean; address?: unknown; subPath?: unknown } | undefined;
  if (!c || c.autoDetect || typeof c.address !== 'string') return null;
  const m = c.address.trim().match(/^([a-z0-9-]+)\/([a-z0-9-]+)(?::([a-z0-9-]+))?$/);
  if (!m) return null;
  const sub = typeof c.subPath === 'string' ? c.subPath.replace(/^\/+|\/+$/g, '') : '';
  return { namespace: m[1], service: m[2], port: m[3] ?? '', path: sub ? `/${sub}` : '' };
}

export interface ServiceLike {
  metadata: { name: string; namespace?: string; labels?: Record<string, string> };
  spec?: { ports?: { port: number }[] };
}

/**
 * Service reads that find the well-known services without listing every Service of
 * the cluster: one GET, then lists narrowed by name or label.
 */
export const SERVICE_LOOKUPS = [
  '/api/v1/services?labelSelector=headlamp-prometheus%3Dtrue',
  '/api/v1/namespaces/istio-system/services/prometheus',
  '/api/v1/services?fieldSelector=metadata.name%3Dprometheus-operated',
  '/api/v1/services?labelSelector=app.kubernetes.io%2Fname%3Dprometheus',
];

/** A Service read's response -> its services: one object or a list. */
export function servicesOf(body: unknown): ServiceLike[] {
  const b = body as { kind?: string; items?: ServiceLike[] } | undefined;
  if (Array.isArray(b?.items)) return b!.items;
  return b?.kind === 'Service' ? [b as unknown as ServiceLike] : [];
}

const appName = (s: ServiceLike) => s.metadata.labels?.['app.kubernetes.io/name'];

/**
 * Well-known services, most specific first, with their ports and API path. Thanos
 * Query and VictoriaMetrics are left out: they often hold the metrics of several
 * clusters, and the map's queries have no cluster filter. They work as an address set.
 */
const WELL_KNOWN: {
  match: (s: ServiceLike) => boolean;
  /** Ports to try, in order; none: every port of the Service, in its order. */
  ports?: number[];
  path?: string;
}[] = [
  // The label the Headlamp Prometheus plugin's own auto-detect looks for first.
  { match: s => s.metadata.labels?.['headlamp-prometheus'] === 'true' },
  {
    match: s => s.metadata.namespace === 'istio-system' && s.metadata.name === 'prometheus',
    ports: [9090],
  },
  { match: s => s.metadata.name === 'prometheus-operated', ports: [9090] },
  { match: s => appName(s) === 'prometheus', ports: [9090, 80] },
];

/** At most this many of the addresses found are checked for Istio metrics. */
export const MAX_DETECTED = 6;

/**
 * The addresses of the well-known services in `services`, in WELL_KNOWN order, then by
 * namespace/name, then in the rule's port order: one per known port a Service has, as
 * its query API may be on any of them. All of them; the caller checks MAX_DETECTED.
 */
export function detectCandidates(services: ServiceLike[]): Candidate[] {
  const sorted = [...services].sort((a, b) =>
    `${a.metadata.namespace}/${a.metadata.name}`.localeCompare(
      `${b.metadata.namespace}/${b.metadata.name}`
    )
  );
  const found = new Map<string, Candidate>();
  for (const rule of WELL_KNOWN) {
    for (const s of sorted.filter(rule.match)) {
      const own = s.spec?.ports?.map(p => p.port) ?? [];
      for (const port of rule.ports?.filter(p => own.includes(p)) ?? own) {
        const endpoint = {
          namespace: s.metadata.namespace ?? 'default',
          service: s.metadata.name,
          port: String(port),
          path: rule.path ?? '',
        };
        const key = endpointLabel(endpoint);
        if (!found.has(key)) found.set(key, { endpoint, origin: 'detected' });
      }
    }
  }
  return [...found.values()];
}

/** How far the search for a well-known service got, for the map to say it. */
export interface Search {
  /** The Prometheus plugin's address was tried as well. */
  plugin: boolean;
  /** Addresses found, and how many of them were checked (at most MAX_DETECTED). */
  found: number;
  checked: number;
  /** A Service read was refused (403), or failed another way; a 404 is a plain miss. */
  denied: boolean;
  failed: boolean;
}

/** A Service read that threw -> what it says about the search. */
export function readFailure(err: { status?: number } | undefined): 'missing' | 'denied' | 'failed' {
  if (err?.status === 404) return 'missing';
  return err?.status === 403 ? 'denied' : 'failed';
}

/** What the search tried, e.g. "the Prometheus plugin's address and 6 of the 9 services found". */
export function searchText(s: Search): string {
  const services =
    s.found === 0
      ? 'no well-known service found'
      : s.checked < s.found
      ? `${s.checked} of the ${s.found} services found`
      : `the ${s.found === 1 ? 'service' : `${s.found} services`} found`;
  const what = s.plugin ? `the Prometheus plugin's address and ${services}` : services;
  const gaps = [s.denied && 'reading Services is not allowed', s.failed && 'a Service read failed'];
  const notes = gaps.filter(Boolean);
  return notes.length ? `${what} (${notes.join('; ')})` : what;
}

/** API server path to the Prometheus API root of `e`. */
export function proxyPath(e: PrometheusEndpoint): string {
  const service = e.port ? `${e.service}:${e.port}` : e.service;
  return `/api/v1/namespaces/${e.namespace}/services/${service}/proxy${e.path}`;
}

export function endpointLabel(e: PrometheusEndpoint): string {
  return `${e.namespace}/${e.service}${e.port ? `:${e.port}` : ''}${e.path}`;
}

/**
 * Cheap check that the Istio metrics the map reads are there: the byte metrics, as one
 * sample. A Prometheus that keeps request counts but drops the bytes would draw nothing.
 */
export const ISTIO_PROBE = `group({__name__=~"${BYTES.join('|')}"})`;

export type ProbeResult = 'ok' | 'empty' | 'forbidden' | 'unreachable';

/** A probe response, or the error it threw -> what it says about the service. */
export function probeResult(body: unknown, error?: { status?: number }): ProbeResult {
  if (error) return error.status === 403 ? 'forbidden' : 'unreachable';
  const b = body as { status?: string; data?: { result?: unknown[] } } | undefined;
  if (b?.status !== 'success') return 'unreachable';
  return b.data?.result?.length ? 'ok' : 'empty';
}

/**
 * Probe results, in candidate order -> the one to show: the first with Istio metrics,
 * else the first refused (to say "not allowed"), else the first without Istio metrics,
 * else the first. Null when there is no candidate.
 */
export function pick(
  list: Candidate[],
  results: ProbeResult[]
): (Candidate & { result: ProbeResult }) | null {
  for (const wanted of ['ok', 'forbidden', 'empty', 'unreachable'] as ProbeResult[]) {
    const i = results.indexOf(wanted);
    if (i >= 0 && list[i]) return { ...list[i], result: wanted };
  }
  return null;
}

/**
 * The candidates other than `chosen` that have Istio metrics too: a team's own
 * Prometheus may hold part of the traffic only, so the map names the others the viewer
 * can set instead.
 */
export function othersWithMetrics(
  list: Candidate[],
  results: ProbeResult[],
  chosen: PrometheusEndpoint
): PrometheusEndpoint[] {
  return list
    .filter((c, i) => results[i] === 'ok' && endpointLabel(c.endpoint) !== endpointLabel(chosen))
    .map(c => c.endpoint);
}
