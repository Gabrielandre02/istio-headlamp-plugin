/**
 * Fields a resource leaves unset show the value Istio takes from the mesh
 * config of the resource's cluster, not the API's own default.
 */
import { render, screen } from '@testing-library/react';
import { ReactNode } from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Row } from '../components/common/SpecSection';
import { destinationRuleHeaderInfo } from '../components/detail/DestinationRuleDetail';
import { MeshDefault } from '../components/detail/MeshDefault';
import { sidecarHeaderInfo } from '../components/detail/MiscDetail';
import { serviceEntryHeaderInfo } from '../components/detail/ServiceEntryDetail';
import { virtualServiceHeaderInfo } from '../components/detail/VirtualServiceDetail';
import { meshOutboundMode } from '../lib/meshConfigParse';

const mesh = vi.hoisted(() => ({
  result: {} as Record<string, unknown>,
  clusters: [] as unknown[],
}));

vi.mock('../lib/meshConfig', () => ({
  useMeshConfig: (cluster?: string) => {
    mesh.clusters.push(cluster);
    return mesh.result;
  },
}));
vi.mock('@kinvolk/headlamp-plugin/lib/CommonComponents', () => ({
  SectionBox: ({ children }: { children: ReactNode }) => <>{children}</>,
}));
vi.mock('../components/common/Badges', () => ({ EnumChip: () => null }));
vi.mock('../components/common/HostLink', () => ({ HostLink: () => null, HostList: () => null }));
vi.mock('../resources/base', async () => ({
  describeExportTo: (await vi.importActual<typeof import('../lib/analyze')>('../lib/analyze'))
    .describeExportTo,
}));
vi.mock('../resources/networking', () => ({}));
vi.mock('../resources/extensions', () => ({}));
vi.mock('../resources/telemetry', () => ({}));

const valueOf = (rows: Row[], name: string) => {
  render(<>{rows.find(r => r.name === name)?.value}</>);
};

describe('MeshDefault', () => {
  beforeEach(() => {
    mesh.result = {};
    mesh.clusters = [];
  });

  it("names the mesh's value, read from the resource's cluster", () => {
    mesh.result = { meshConfig: { outboundTrafficPolicy: { mode: 'REGISTRY_ONLY' } } };
    render(<MeshDefault cluster="b" valueOf={meshOutboundMode} />);
    expect(screen.getByText('REGISTRY_ONLY (mesh default)')).toBeTruthy();
    expect(mesh.clusters).toEqual(['b']);
  });

  it('says nothing more while the mesh config loads', () => {
    mesh.result = { configLoading: true };
    render(<MeshDefault valueOf={meshOutboundMode} />);
    expect(screen.getByText('mesh default')).toBeTruthy();
  });

  it('says the mesh config was not read when it fails or is missing', () => {
    mesh.result = { error: { status: 403 }, meshConfig: {} };
    const { unmount } = render(<MeshDefault valueOf={meshOutboundMode} />);
    expect(screen.getByText('mesh default (not read)')).toBeTruthy();
    unmount();
    mesh.result = {};
    render(<MeshDefault valueOf={meshOutboundMode} />);
    expect(screen.getByText('mesh default (not read)')).toBeTruthy();
  });
});

describe('detail headers', () => {
  beforeEach(() => {
    mesh.result = {
      meshConfig: {
        outboundTrafficPolicy: { mode: 'REGISTRY_ONLY' },
        defaultDestinationRuleExportTo: ['.'],
        defaultVirtualServiceExportTo: ['vs-readers'],
        defaultServiceExportTo: ['se-readers'],
      },
    };
    mesh.clusters = [];
  });

  it("shows a Sidecar with no policy as the mesh's", () => {
    valueOf(sidecarHeaderInfo({ cluster: 'a', spec: {} } as any), 'Outbound traffic policy');
    expect(screen.getByText('REGISTRY_ONLY (mesh default)')).toBeTruthy();
    expect(mesh.clusters).toEqual(['a']);
  });

  it("shows a Sidecar's own policy as it is", () => {
    valueOf(
      sidecarHeaderInfo({ spec: { outboundTrafficPolicy: { mode: 'ALLOW_ANY' } } } as any),
      'Outbound traffic policy'
    );
    expect(screen.getByText('ALLOW_ANY')).toBeTruthy();
    expect(mesh.clusters).toEqual([]);
  });

  it('shows a Sidecar policy with no mode as REGISTRY_ONLY, its own', () => {
    valueOf(
      sidecarHeaderInfo({ spec: { outboundTrafficPolicy: {} } } as any),
      'Outbound traffic policy'
    );
    expect(screen.getByText('REGISTRY_ONLY')).toBeTruthy();
    expect(mesh.clusters).toEqual([]);
  });

  it("shows a DestinationRule with no exportTo as the mesh's default for its kind", () => {
    valueOf(
      destinationRuleHeaderInfo({ cluster: 'a', spec: {}, subsetNames: [] } as any),
      'Export to'
    );
    expect(screen.getByText('. (this namespace) (mesh default)')).toBeTruthy();
  });

  it("shows a VirtualService and a ServiceEntry with no exportTo as their kind's default", () => {
    const meta = { cluster: 'a', metadata: { name: 'x', namespace: 'shop' } };
    valueOf(
      virtualServiceHeaderInfo({ ...meta, spec: { hosts: ['x'] }, routeCount: 0 } as any),
      'Export to'
    );
    expect(screen.getByText('vs-readers (mesh default)')).toBeTruthy();
    valueOf(serviceEntryHeaderInfo({ ...meta, spec: { hosts: ['x'] } } as any), 'Export to');
    expect(screen.getByText('se-readers (mesh default)')).toBeTruthy();
  });

  it("shows a DestinationRule's own exportTo as it is", () => {
    valueOf(
      destinationRuleHeaderInfo({ spec: { exportTo: ['*'] }, subsetNames: [] } as any),
      'Export to'
    );
    expect(screen.getByText('* (all namespaces)')).toBeTruthy();
  });
});
