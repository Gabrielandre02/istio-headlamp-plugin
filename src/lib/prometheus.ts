import { ApiProxy, ConfigStore, Utils } from '@kinvolk/headlamp-plugin/lib';
import { useEffect, useState } from 'react';
import {
  Candidate,
  detectCandidates,
  endpointLabel,
  EndpointOrigin,
  fromPrometheusPlugin,
  ISTIO_PROBE,
  MAX_DETECTED,
  othersWithMetrics,
  pick,
  ProbeResult,
  probeResult,
  PrometheusEndpoint,
  proxyPath,
  readFailure,
  Search,
  SERVICE_LOOKUPS,
  ServiceLike,
  servicesOf,
  settingFor,
} from './prometheusParse';
import { settingsStore } from './settings';

/** The Headlamp Prometheus plugin's settings, per cluster, under its package name. */
const prometheusPluginStore = new ConfigStore<Record<string, unknown>>('prometheus');

export type PrometheusState =
  /** Nothing set for the cluster, and no well-known service found. */
  | { state: 'unset'; search: Search }
  | { state: 'checking' }
  /** The address set for the cluster is not `namespace/service:port/path`. */
  | { state: 'invalid'; address: string }
  /**
   * The service answered: `ok` has Istio metrics, the others say what is wrong. Without
   * an address set, `search` says what else was tried.
   */
  | {
      state: ProbeResult;
      endpoint: PrometheusEndpoint;
      origin: EndpointOrigin;
      search?: Search;
      /** Other candidates with Istio metrics, which the viewer may want to set instead. */
      others?: PrometheusEndpoint[];
    };

/**
 * One lookup per cluster and settings, shared by every component that asks. Only a
 * lookup that found Istio metrics is kept: after a failure, opening the page again
 * looks again.
 */
const lookups = new Map<string, Promise<PrometheusState>>();

async function probe(cluster: string, e: PrometheusEndpoint): Promise<ProbeResult> {
  try {
    const body = await ApiProxy.clusterRequest(
      `${proxyPath(e)}/api/v1/query?query=${encodeURIComponent(ISTIO_PROBE)}`,
      { cluster, timeout: 10_000 }
    );
    return probeResult(body);
  } catch (err) {
    return probeResult(undefined, err as { status?: number });
  }
}

async function lookup(
  cluster: string,
  setting: PrometheusEndpoint | null,
  pluginConf: unknown
): Promise<PrometheusState> {
  // An address set for this cluster is the one used, whatever it answers.
  if (setting) {
    return { state: await probe(cluster, setting), endpoint: setting, origin: 'setting' as const };
  }
  // The Prometheus plugin's address is probed while the Service reads run, all at once.
  const fromPlugin = fromPrometheusPlugin(pluginConf);
  const plugin: Candidate[] = fromPlugin
    ? [{ endpoint: fromPlugin, origin: 'prometheus-plugin' }]
    : [];
  const pluginProbe = plugin.map(c => probe(cluster, c.endpoint));
  const reads = await Promise.allSettled(
    SERVICE_LOOKUPS.map(path => ApiProxy.clusterRequest(path, { cluster }))
  );
  const services: ServiceLike[] = reads.flatMap(r =>
    r.status === 'fulfilled' ? servicesOf(r.value) : []
  );
  const failures = reads.map(r => (r.status === 'rejected' ? readFailure(r.reason) : null));
  const same = (c: Candidate) =>
    plugin.some(p => endpointLabel(p.endpoint) === endpointLabel(c.endpoint));
  const found = detectCandidates(services).filter(c => !same(c));
  const detected = found.slice(0, MAX_DETECTED);
  const search: Search = {
    plugin: plugin.length > 0,
    found: found.length,
    checked: detected.length,
    denied: failures.includes('denied'),
    failed: failures.includes('failed'),
  };
  const results = await Promise.all([
    ...pluginProbe,
    ...detected.map(c => probe(cluster, c.endpoint)),
  ]);
  // One ranking for both: the plugin's address first, as it comes first in the list.
  const list = [...plugin, ...detected];
  const best = pick(list, results);
  if (!best) return { state: 'unset', search };
  const others = othersWithMetrics(list, results, best.endpoint);
  return { state: best.result, endpoint: best.endpoint, origin: best.origin, search, others };
}

/**
 * The Prometheus of this cluster: the one this plugin's settings give it, else the one
 * the Prometheus plugin has, else a well-known service with Istio metrics.
 */
export function usePrometheus(): PrometheusState {
  const cluster = Utils.getCluster() ?? '';
  const set = settingFor(settingsStore.useConfig()()?.prometheus, cluster);
  const setting = set && 'endpoint' in set ? set.endpoint : null;
  const invalid = set && 'invalid' in set ? set.invalid : null;
  const pluginConf = prometheusPluginStore.useConfig()()?.[cluster];
  const key = `${cluster}|${JSON.stringify(setting)}|${JSON.stringify(pluginConf ?? null)}`;
  const [result, setResult] = useState<{ key: string; state: PrometheusState } | null>(null);

  useEffect(() => {
    if (!cluster || invalid) return;
    let alive = true;
    if (!lookups.has(key)) lookups.set(key, lookup(cluster, setting, pluginConf));
    lookups.get(key)!.then(state => {
      if (state.state !== 'ok') lookups.delete(key);
      if (alive) setResult({ key, state });
    });
    return () => {
      alive = false;
    };
  }, [key]);

  if (invalid) return { state: 'invalid', address: invalid };
  return result?.key === key ? result.state : { state: 'checking' };
}

/**
 * Forgets the Prometheus found for `cluster`, when a query shows it no longer answers:
 * opening the map again looks again, and may find another one.
 */
export function forgetPrometheus(cluster: string) {
  for (const key of [...lookups.keys()]) if (key.startsWith(`${cluster}|`)) lookups.delete(key);
}

/** Instant query; throws the API error (with its `status`) or the Prometheus error. */
export async function promQuery(cluster: string, prefix: string, expr: string): Promise<any[]> {
  const body = await ApiProxy.clusterRequest(
    `${prefix}/api/v1/query?query=${encodeURIComponent(expr)}`,
    { cluster, timeout: 30_000 }
  );
  if (body?.status !== 'success') throw new Error(body?.error ?? 'query failed');
  return body.data?.result ?? [];
}
