/**
 * With several clusters selected, the Proxy Configs page shows each cluster's
 * mesh default from that cluster's own mesh config.
 */
import { render, screen } from '@testing-library/react';
import { ReactNode } from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { ProxyConfigsPage } from '../components/detail/ProxyConfigsPage';

const mocks = vi.hoisted(() => ({ clusters: [] as string[] }));

vi.mock('@kinvolk/headlamp-plugin/lib', () => ({
  K8s: { useSelectedClusters: () => mocks.clusters },
}));
vi.mock('@kinvolk/headlamp-plugin/lib/CommonComponents', () => ({
  SectionHeader: ({ title }: { title: string }) => <h2>{title}</h2>,
  SectionBox: ({ children }: { children: ReactNode }) => <section>{children}</section>,
}));
vi.mock('../resources/networking', () => ({ ProxyConfig: {} }));
vi.mock('../components/common/GenericList', () => ({ GenericList: () => null }));
vi.mock('../components/common/SpecSection', () => ({
  ChipList: () => null,
  SpecSection: ({ rows }: { rows: { name: string; value: ReactNode }[] }) => (
    <ul>
      {rows.map(r => (
        <li key={r.name}>
          {r.name}: {r.value}
        </li>
      ))}
    </ul>
  ),
}));
vi.mock('../components/common/SpecTree', () => ({ SpecTree: () => null }));
// Each cluster's mesh config sets a different concurrency; with no cluster, 1.
vi.mock('../lib/meshConfig', () => ({
  isForbidden: () => false,
  useMeshConfig: (cluster?: string) => ({
    defaultConfig: { concurrency: cluster ? { a: 2, b: 4 }[cluster] : 1 },
    sourceName: 'istio',
    namespace: 'istio-system',
    configLoading: false,
    error: null,
    configMapsBySettings: false,
    where: 'known',
    runningMeshConfigs: ['istio'],
    sharesMeshConfig: false,
    managed: false,
    elsewhere: [],
  }),
}));

describe('ProxyConfigsPage', () => {
  beforeEach(() => {
    mocks.clusters = [];
  });

  it("shows each selected cluster's mesh default under its name", () => {
    mocks.clusters = ['a', 'b'];
    render(<ProxyConfigsPage />);
    const headers = screen.getAllByRole('heading').map(h => h.textContent);
    expect(headers).toEqual(['Proxy configuration', 'a', 'b']);
    const concurrency = screen.getAllByText(/^Concurrency:/).map(row => row.textContent);
    expect(concurrency).toEqual(['Concurrency: 2', 'Concurrency: 4']);
  });

  it('shows one mesh default with no cluster header for one cluster', () => {
    mocks.clusters = ['a'];
    render(<ProxyConfigsPage />);
    expect(screen.getAllByRole('heading').map(h => h.textContent)).toEqual(['Proxy configuration']);
    // With one cluster, the mesh config is read as before, for the current cluster.
    expect(screen.getByText(/^Concurrency:/).textContent).toBe('Concurrency: 1');
  });
});
