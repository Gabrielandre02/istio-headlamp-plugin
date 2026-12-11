/**
 * With several clusters selected, each gets its own Waypoints section, read
 * from that cluster alone: one cluster's istiod cannot vouch for another's
 * missing ztunnel.
 */
import { render, screen } from '@testing-library/react';
import { ReactNode } from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { WaypointsPage } from '../ambient/Waypoints';

const mocks = vi.hoisted(() => ({
  clusters: [] as string[],
  statusCalls: [] as (string | undefined)[],
}));

vi.mock('@kinvolk/headlamp-plugin/lib', () => ({
  K8s: {
    useSelectedClusters: () => mocks.clusters,
    ResourceClasses: { Namespace: {}, Service: {} },
  },
}));
vi.mock('@kinvolk/headlamp-plugin/lib/CommonComponents', () => ({
  Link: ({ children }: { children: ReactNode }) => <>{children}</>,
  SectionHeader: ({ title }: { title: string }) => <h2>{title}</h2>,
  SectionBox: ({ title, children }: { title: string; children: ReactNode }) => (
    <section aria-label={title}>{children}</section>
  ),
}));
vi.mock('../ambient/Overview', () => ({
  DataPlaneUnknownReasons: () => <>istiod's namespace was not found</>,
  WaypointSection: () => null,
}));
vi.mock('../resources/security', () => ({ AuthorizationPolicy: {} }));
vi.mock('../lib/useWaypoints', () => ({
  useWaypoints: () => ({
    waypoints: [],
    undecided: [],
    classesFor: () => undefined,
    loadingFor: () => false,
    loading: false,
  }),
}));
vi.mock('../lib/useReadScope', () => ({
  useCoveredList: () => ({
    query: Object.assign([[], null], { items: [], errors: [] }),
    list: { state: 'complete', pending: [], limited: false, missingNamespaces: [] },
  }),
  useReadScope: () => ({ clusters: mocks.clusters, limitFor: () => undefined }),
}));
vi.mock('../lib/meshConfig', () => ({
  useMeshConfig: () => ({ where: undefined, rootWhy: undefined }),
}));
// Cluster a found istiod and ztunnel; cluster b refused the cluster-wide
// Deployment list, so its missing ztunnel stays unconfirmed.
vi.mock('../lib/detect', () => ({
  useMeshStatus: (cluster?: string) => {
    mocks.statusCalls.push(cluster);
    const undiscovered = cluster === 'b';
    return {
      gateways: [],
      gatewayListState: 'complete',
      gatewayListBySettings: false,
      loading: false,
      ambientEnabled: !undiscovered,
      ztunnelUnknown: undiscovered,
      dataPlaneNamespaceUnconfirmed: undiscovered,
    };
  },
}));

beforeEach(() => {
  mocks.statusCalls.length = 0;
});

describe('WaypointsPage', () => {
  it('reads each selected cluster on its own', () => {
    mocks.clusters = ['a', 'b'];
    render(<WaypointsPage />);
    expect(new Set(mocks.statusCalls)).toEqual(new Set(['a', 'b']));
    expect(screen.getAllByRole('heading').map(h => h.textContent)).toEqual(['a', 'b']);
    // Only b's section is unknown; a's istiod does not hide b's failed lookup.
    const unknown = screen.getAllByText(/Cannot determine whether ambient mode is installed/);
    expect(unknown).toHaveLength(1);
    const b = screen.getByRole('heading', { name: 'b' });
    expect(b.compareDocumentPosition(unknown[0]) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it('keeps one unlabelled page for a single cluster', () => {
    mocks.clusters = ['a'];
    render(<WaypointsPage />);
    expect(new Set(mocks.statusCalls)).toEqual(new Set([undefined]));
    expect(screen.queryAllByRole('heading')).toHaveLength(0);
  });
});
