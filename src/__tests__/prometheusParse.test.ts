import { describe, expect, it } from 'vitest';
import {
  Candidate,
  detectCandidates,
  endpointLabel,
  fromPrometheusPlugin,
  ISTIO_PROBE,
  MAX_DETECTED,
  othersWithMetrics,
  parseAddress,
  pick,
  probeResult,
  proxyPath,
  readFailure,
  searchText,
  ServiceLike,
  servicesOf,
  settingFor,
} from '../lib/prometheusParse';
import { BYTES } from '../lib/trafficQuery';

describe('parseAddress', () => {
  it('reads namespace/service:port and an optional path', () => {
    expect(parseAddress('mon/vmselect:8481/select/0/prometheus/')).toEqual({
      namespace: 'mon',
      service: 'vmselect',
      port: '8481',
      path: '/select/0/prometheus',
    });
    expect(parseAddress(' istio-system/prometheus:9090 ')?.path).toBe('');
  });

  it('rejects anything else', () => {
    for (const bad of ['prometheus:9090', 'http://prometheus:9090', 'a/b', '', undefined]) {
      expect(parseAddress(bad)).toBeNull();
    }
  });

  it('picks the address of the cluster', () => {
    const rows = [
      { clusters: ['kind'], address: 'istio-system/prometheus:9090' },
      { clusters: ['prod-a', 'prod-b'], address: 'not an address' },
      { clusters: ['prod-b'], address: 'mon/vmselect:8481/select/0/prometheus' },
      { clusters: ['prod-b'], address: 'mon/other:9090' },
    ];
    const service = (cluster: string) => {
      const s = settingFor(rows, cluster);
      return s && 'endpoint' in s ? s.endpoint.service : s;
    };
    expect(service('kind')).toBe('prometheus');
    expect(service('prod-b')).toBe('vmselect');
    expect(service('other')).toBeNull();
    expect(settingFor(undefined, 'kind')).toBeNull();
    expect(settingFor([{ cluster: 'kind', address: 'a/b:1' }], 'kind')).toBeNull();
  });

  it('reports an address set that is not one, rather than looking elsewhere', () => {
    expect(settingFor([{ clusters: ['a'], address: ' monitoring/prometheus ' }], 'a')).toEqual({
      invalid: 'monitoring/prometheus',
    });
    expect(settingFor([{ clusters: ['a'], address: '  ' }], 'a')).toBeNull();
  });

  it('goes through the service proxy', () => {
    const e = parseAddress('m/p:9090/x')!;
    expect(proxyPath(e)).toBe('/api/v1/namespaces/m/services/p:9090/proxy/x');
    expect(endpointLabel(e)).toBe('m/p:9090/x');
  });
});

describe('probeResult', () => {
  it('needs Istio metrics, not only an answer', () => {
    expect(probeResult({ status: 'success', data: { result: [{}] } })).toBe('ok');
    expect(probeResult({ status: 'success', data: { result: [] } })).toBe('empty');
    expect(probeResult({ status: 'error' })).toBe('unreachable');
  });

  it('says not allowed rather than not found', () => {
    expect(probeResult(undefined, { status: 403 })).toBe('forbidden');
    expect(probeResult(undefined, { status: 503 })).toBe('unreachable');
  });
});

describe('fromPrometheusPlugin', () => {
  it('takes a fixed address, with or without a port, and its subPath', () => {
    expect(fromPrometheusPlugin({ autoDetect: false, address: 'mon/prom:9090' })).toEqual({
      namespace: 'mon',
      service: 'prom',
      port: '9090',
      path: '',
    });
    const e = fromPrometheusPlugin({
      autoDetect: false,
      address: 'mon/vm',
      subPath: '/select/0/',
    })!;
    expect(proxyPath(e)).toBe('/api/v1/namespaces/mon/services/vm/proxy/select/0');
    expect(endpointLabel(e)).toBe('mon/vm/select/0');
    // As in the Prometheus plugin, an address without autoDetect is used.
    expect(fromPrometheusPlugin({ address: 'mon/prom:9090' })?.service).toBe('prom');
  });

  it('leaves its auto-detection, and anything else, to the well-known services', () => {
    for (const conf of [
      undefined,
      { autoDetect: true, address: 'mon/prom:9090' },
      { autoDetect: false },
      { autoDetect: false, address: 'http://prom:9090' },
    ]) {
      expect(fromPrometheusPlugin(conf)).toBeNull();
    }
  });
});

const svc = (namespace: string, name: string, ports: number[], app?: string): ServiceLike => ({
  metadata: { namespace, name, labels: app ? { 'app.kubernetes.io/name': app } : {} },
  spec: { ports: ports.map(port => ({ port })) },
});

describe('well-known services', () => {
  it('reads one Service or a list', () => {
    const one = { kind: 'Service', ...svc('istio-system', 'prometheus', [9090]) };
    expect(servicesOf(one)).toHaveLength(1);
    expect(servicesOf({ kind: 'ServiceList', items: [one, one] })).toHaveLength(2);
    expect(servicesOf({ kind: 'Status', code: 404 })).toEqual([]);
  });

  it('are tried most specific first, on their known port', () => {
    const found = detectCandidates([
      svc('mon', 'vmselect-lts', [8481], 'vmselect'),
      svc('mon', 'thanos', [10902], 'thanos-query'),
      svc('mon', 'vmselect-k8s', [8481], 'vmselect'),
      svc('mon', 'prometheus-operated', [9090], 'prometheus'),
      svc('istio-system', 'prometheus', [9090]),
      svc('mon', 'grafana', [80], 'grafana'),
      svc('mon', 'prom', [8080], 'prometheus'),
    ]);
    // Thanos Query and vmselect may hold other clusters' metrics: never found.
    expect(found.map(c => endpointLabel(c.endpoint))).toEqual([
      'istio-system/prometheus:9090',
      'mon/prometheus-operated:9090',
    ]);
    expect(found.every(c => c.origin === 'detected')).toBe(true);
  });

  it('start with the label the Prometheus plugin looks for, on all its ports', () => {
    const marked: ServiceLike = {
      metadata: { namespace: 'obs', name: 'main', labels: { 'headlamp-prometheus': 'true' } },
      spec: { ports: [{ port: 8080 }, { port: 9090 }] },
    };
    const found = detectCandidates([svc('istio-system', 'prometheus', [9090]), marked]);
    expect(found.map(c => endpointLabel(c.endpoint))).toEqual([
      'obs/main:8080',
      'obs/main:9090',
      'istio-system/prometheus:9090',
    ]);
  });

  it('are tried on each known port, in the rule order whatever the Service order', () => {
    const found = detectCandidates([svc('mon', 'prom', [80, 9090], 'prometheus')]);
    expect(found.map(c => c.endpoint.port)).toEqual(['9090', '80']);
  });

  it('are all returned: the lookup checks the first MAX_DETECTED', () => {
    const many = Array.from({ length: 10 }, (_, i) => svc(`ns${i}`, 'p', [9090], 'prometheus'));
    expect(detectCandidates(many)).toHaveLength(10);
    expect(MAX_DETECTED).toBe(6);
  });
});

describe('pick', () => {
  const c = (service: string): Candidate => ({
    endpoint: { namespace: 'n', service, port: '9090', path: '' },
    origin: 'detected',
  });
  const list = [c('a'), c('b'), c('c')];

  it('takes the first with Istio metrics', () => {
    expect(pick(list, ['empty', 'ok', 'ok'])?.endpoint.service).toBe('b');
  });

  it('else says not allowed, then no Istio metrics, then no answer', () => {
    expect(pick(list, ['empty', 'forbidden', 'unreachable'])).toMatchObject({
      result: 'forbidden',
      endpoint: { service: 'b' },
    });
    expect(pick(list, ['unreachable', 'empty', 'unreachable'])?.result).toBe('empty');
    expect(pick(list, ['unreachable', 'unreachable', 'unreachable'])?.endpoint.service).toBe('a');
    expect(pick([], [])).toBeNull();
  });

  it('names the other candidates with Istio metrics', () => {
    const others = othersWithMetrics(list, ['empty', 'ok', 'ok'], list[1].endpoint);
    expect(others.map(e => e.service)).toEqual(['c']);
    expect(othersWithMetrics(list, ['ok', 'empty', 'empty'], list[0].endpoint)).toEqual([]);
  });

  it("ranks the Prometheus plugin's address and the services found together", () => {
    const plugin: Candidate = { ...c('plugin'), origin: 'prometheus-plugin' };
    const both = [plugin, c('found')];
    expect(pick(both, ['unreachable', 'forbidden'])).toMatchObject({
      result: 'forbidden',
      origin: 'detected',
    });
    expect(pick(both, ['ok', 'ok'])?.origin).toBe('prometheus-plugin');
    expect(pick(both, ['unreachable', 'unreachable'])?.origin).toBe('prometheus-plugin');
  });
});

describe('the probe', () => {
  it('asks for the byte metrics the map reads, not request counts', () => {
    for (const m of BYTES) expect(ISTIO_PROBE).toContain(m);
    expect(ISTIO_PROBE).not.toContain('istio_requests_total');
    expect(ISTIO_PROBE).toMatch(/^group\(\{__name__=~"[^"]+"\}\)$/);
  });
});

describe('the search', () => {
  const none = { plugin: false, found: 0, checked: 0, denied: false, failed: false };

  it('tells a refused or failed Service read from a plain miss', () => {
    expect(readFailure({ status: 404 })).toBe('missing');
    expect(readFailure({ status: 403 })).toBe('denied');
    expect(readFailure({ status: 500 })).toBe('failed');
    expect(readFailure(undefined)).toBe('failed');
  });

  it('says what it tried', () => {
    expect(searchText(none)).toBe('no well-known service found');
    expect(searchText({ ...none, plugin: true, found: 9, checked: 6 })).toBe(
      "the Prometheus plugin's address and 6 of the 9 services found"
    );
    expect(searchText({ ...none, found: 1, checked: 1 })).toBe('the service found');
    expect(searchText({ ...none, found: 2, checked: 2, denied: true })).toBe(
      'the 2 services found (reading Services is not allowed)'
    );
    expect(searchText({ ...none, failed: true, denied: true })).toBe(
      'no well-known service found (reading Services is not allowed; a Service read failed)'
    );
  });
});
