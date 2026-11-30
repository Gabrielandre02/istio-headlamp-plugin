import { describe, expect, it } from 'vitest';
import { anyOf, namespaceTrafficQuery, workloadTrafficQuery } from '../lib/trafficQuery';

const count = (s: string, part: string) => s.split(part).length - 1;
const BYTES = [
  'istio_tcp_sent_bytes_total',
  'istio_tcp_received_bytes_total',
  'istio_request_bytes_sum',
  'istio_response_bytes_sum',
];
const WL =
  'source_workload_namespace, source_workload, destination_workload_namespace, destination_workload';

describe('traffic queries', () => {
  const ns = namespaceTrafficQuery('5m');
  const wl = workloadTrafficQuery(['shop'], '1m');

  it('aggregate in Prometheus: namespace pairs, or workload pairs', () => {
    expect(ns).toMatch(
      /^sum by \(source_workload_namespace, destination_workload_namespace, connection_security_policy\)/
    );
    expect(
      wl.startsWith(`sum by (${WL}, source_app, destination_app, connection_security_policy)`)
    ).toBe(true);
    expect(ns).not.toMatch(/^sum by \([^)]*source_app/);
  });

  it('read each byte metric apart, so sent and received do not collide', () => {
    expect(count(ns, 'label_replace(')).toBe(12);
    for (const m of ['istio_tcp_sent_bytes_total{', 'istio_request_bytes_sum{']) {
      expect(ns).toContain(m);
    }
    expect(ns).not.toContain('__name__');
  });

  it('keep source reports only for pairs no destination reports, in any byte metric', () => {
    const [kept, dropIf] = ns.split(`unless on (${WL})`);
    expect(dropIf).toBeDefined();
    for (const m of BYTES) {
      expect(dropIf).toContain(`${m}{reporter="destination"`);
      expect(kept).toContain(`${m}{reporter="source"`);
    }
    expect(dropIf).not.toContain('reporter="source"');
    expect(ns).not.toContain('connection_security_policy!=');
  });

  it('filter on the namespaces, both directions, in every selector', () => {
    expect(count(wl, 'source_workload_namespace=~"shop"')).toBe(12);
    expect(count(wl, 'destination_workload_namespace=~"shop"')).toBe(12);
    expect(workloadTrafficQuery(['a', 'b'])).toContain('=~"a|b"');
    expect(anyOf(['a.b', 'c"d'])).toBe('a\\\\.b|c\\"d');
  });

  it('are balanced', () => {
    for (const q of [ns, wl]) {
      expect(count(q, '(')).toBe(count(q, ')'));
    }
  });
});
