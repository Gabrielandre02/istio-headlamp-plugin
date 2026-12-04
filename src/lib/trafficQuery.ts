/**
 * PromQL for the Traffic Map, from Istio's standard metrics.
 *
 * Kept free of Headlamp and React imports so it can be tested without a cluster.
 *
 * ztunnel reports TCP bytes (istio_tcp_*); sidecars and gateways report TCP bytes
 * the same way and HTTP bytes apart (istio_request_bytes, istio_response_bytes). The
 * destination's report sees every flow into a mesh workload, with the security policy
 * it used. A source report is kept only for a workload pair no destination reports in
 * any of these metrics (flows leaving the mesh, or going to a waypoint), with `unless`:
 * a sidecar calling an ambient workload over HTTP reports HTTP bytes, while the
 * destination's ztunnel reports TCP bytes, and the flow must still count once. A
 * sidecar source does not know the policy.
 *
 * Waypoints report with reporter="waypoint", which is not read: behind a waypoint the
 * map draws client -> waypoint -> service.
 *
 * rate() drops the metric name, and the sent and received bytes of one flow then share
 * every label, which Prometheus refuses in one vector: each metric is computed apart,
 * tagged with label_replace, and summed.
 *
 * Aggregation and filtering happen in Prometheus: a refresh costs one query whatever
 * the size of the cluster.
 */

/** The byte metrics the map reads; a Prometheus is used only once it has them. */
export const BYTES = [
  'istio_tcp_sent_bytes_total',
  'istio_tcp_received_bytes_total',
  'istio_request_bytes_sum',
  'istio_response_bytes_sum',
];

/** Rate windows, shortest first. */
export const WINDOWS = ['1m', '5m', '15m', '1h'] as const;
export type Window = (typeof WINDOWS)[number];
export const DEFAULT_WINDOW: Window = '5m';

const WL =
  'source_workload_namespace, source_workload, destination_workload_namespace, destination_workload';
const NS = 'source_workload_namespace, destination_workload_namespace';
/** The `app` label of each end, kept so the map can group workloads by app. */
const APPS = 'source_app, destination_app';

/** Escape a value for a PromQL label matcher. */
export const esc = (s: string) => s.replace(/\\/g, '\\\\').replace(/"/g, '\\"');

/** A regex matching exactly these values, escaped for a PromQL `=~` matcher. */
export const anyOf = (values: string[]) =>
  esc(values.map(v => v.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|'));

/**
 * `inner` for every flow, or for the flows that start or end in one of `namespaces`:
 * two selectors joined with `or`, which drops the series both return.
 */
function scoped(namespaces: string[], inner: (matchers: string) => string): string {
  if (!namespaces.length) return inner('');
  const ns = anyOf(namespaces);
  return (
    `(${inner(`, source_workload_namespace=~"${ns}"`)} or ` +
    `${inner(`, destination_workload_namespace=~"${ns}"`)})`
  );
}

/** One reporter's bytes per second, per workload pair and policy, each metric tagged. */
function reported(reporter: string, window: Window, namespaces: string[]): string {
  const by = `${WL}, ${APPS}, connection_security_policy`;
  const one = (metric: string) =>
    `label_replace(${scoped(
      namespaces,
      m => `sum by (${by}) (rate(${metric}{reporter="${reporter}"${m}}[${window}]))`
    )}, "m", "${metric}", "", "")`;
  return `(${BYTES.map(one).join(' or ')})`;
}

/** Destination reports, and source reports of the pairs no destination reports. */
function flows(by: string, window: Window, namespaces: string[]): string {
  const dst = reported('destination', window, namespaces);
  const src = reported('source', window, namespaces);
  return `sum by (${by}) (${dst} or (${src} unless on (${WL}) ${dst}))`;
}

/** Bytes per second between namespaces. */
export function namespaceTrafficQuery(window: Window = DEFAULT_WINDOW): string {
  return flows(`${NS}, connection_security_policy`, window, []);
}

/**
 * Bytes per second of the workloads of `namespaces` (none: of the whole cluster), with
 * peers in any namespace.
 */
export function workloadTrafficQuery(namespaces: string[], window = DEFAULT_WINDOW): string {
  return flows(`${WL}, ${APPS}, connection_security_policy`, window, namespaces);
}
