import { describe, expect, it } from 'vitest';
import {
  meshRootNamespace,
  meshRootsAgree,
  parseMeshConfig,
  pickMeshConfigMap,
} from '../lib/meshConfigParse';

const cm = (name: string, mesh?: string) => ({
  metadata: { name },
  jsonData: { data: mesh === undefined ? {} : { mesh } },
});

describe('pickMeshConfigMap', () => {
  it('prefers the unrevisioned istio ConfigMap', () => {
    const picked = pickMeshConfigMap([cm('istio-1-26-0', 'a: 1'), cm('istio', 'b: 2')]);
    expect(picked?.metadata.name).toBe('istio');
  });

  it('falls back to a revisioned ConfigMap that carries a mesh config', () => {
    const picked = pickMeshConfigMap([cm('istio-sidecar-injector'), cm('istio-1-26-0', 'a: 1')]);
    expect(picked?.metadata.name).toBe('istio-1-26-0');
  });

  it('returns nothing when no ConfigMap holds a mesh config', () => {
    expect(pickMeshConfigMap([cm('istio-ca-root-cert')])).toBeUndefined();
  });

  // An old revision left at zero replicas sorts first but configures nothing.
  it('skips the mesh config of a revision scaled to zero', () => {
    const maps = [cm('istio-1-29', 'rootNamespace: old-root'), cm('istio-1-30', 'a: 1')];
    expect(pickMeshConfigMap(maps)?.metadata.name).toBe('istio-1-29');
    expect(pickMeshConfigMap(maps, ['istio-1-29'])?.metadata.name).toBe('istio-1-30');
  });

  // A default install scaled down after a canary upgrade to a revision.
  it('skips the istio ConfigMap of a default revision scaled to zero', () => {
    const maps = [cm('istio', 'rootNamespace: old-root'), cm('istio-1-30', 'a: 1')];
    expect(pickMeshConfigMap(maps, ['istio'])?.metadata.name).toBe('istio-1-30');
  });
});

describe('parseMeshConfig', () => {
  it('parses nested mesh config', () => {
    const parsed = parseMeshConfig('defaultConfig:\n  discoveryAddress: istiod:15012\n');
    expect(parsed).toEqual({ defaultConfig: { discoveryAddress: 'istiod:15012' } });
  });

  it('returns undefined for missing or unparsable input', () => {
    expect(parseMeshConfig(undefined)).toBeUndefined();
    expect(parseMeshConfig('\tnot: [valid')).toBeUndefined();
  });

  it('returns undefined for a scalar document', () => {
    expect(parseMeshConfig('just-a-string')).toBeUndefined();
  });
});

describe('meshRootNamespace', () => {
  it('reads a custom rootNamespace', () => {
    expect(meshRootNamespace({ rootNamespace: 'mesh-root' })).toBe('mesh-root');
  });

  it('ignores a nested key of the same name', () => {
    expect(meshRootNamespace({ defaultConfig: { rootNamespace: 'nested' } })).toBe('istio-system');
  });

  it('falls back to istio-system without a mesh config', () => {
    expect(meshRootNamespace(undefined)).toBe('istio-system');
  });

  it('falls back to the control-plane namespace, as Istio does', () => {
    expect(meshRootNamespace(undefined, 'aks-istio-system')).toBe('aks-istio-system');
    expect(meshRootNamespace({ rootNamespace: 'mesh-root' }, 'aks-istio-system')).toBe('mesh-root');
  });
});

// A stale `istio` map beside a revision's own can name a different root, and
// pickMeshConfigMap would trust the stale one.
describe('meshRootsAgree', () => {
  it('agrees when one mesh config names the root', () => {
    expect(meshRootsAgree([cm('istio', 'rootNamespace: mesh-root')], 'istio-system')).toBe(true);
  });

  it('agrees when the revisions name the same root, set or defaulted', () => {
    expect(
      meshRootsAgree(
        [cm('istio', 'trustDomain: a'), cm('istio-canary', 'rootNamespace: istio-system')],
        'istio-system'
      )
    ).toBe(true);
  });

  it('does not agree when a revision names another root', () => {
    expect(
      meshRootsAgree(
        [cm('istio', 'trustDomain: a'), cm('istio-canary', 'rootNamespace: mesh-root')],
        'istio-system'
      )
    ).toBe(false);
  });

  it('does not agree when a mesh config cannot be parsed', () => {
    expect(meshRootsAgree([cm('istio', 'rootNamespace: [')], 'istio-system')).toBe(false);
  });

  // istiod runs on its defaults without one, so the fallback is the root.
  it('agrees when there is no mesh config at all', () => {
    expect(meshRootsAgree([cm('istio-ca-root-cert')], 'istio-system')).toBe(true);
  });

  // The page shows the picked map's root. An `istio` map with no mesh config
  // gives the fallback, which a revision naming another root contradicts.
  it('disagrees when the picked map has no mesh config and a revision names a root', () => {
    expect(
      meshRootsAgree([cm('istio'), cm('istio-canary', 'rootNamespace: mesh-root')], 'istio-system')
    ).toBe(false);
  });

  it('agrees when the picked map has no mesh config and a revision names the fallback', () => {
    expect(
      meshRootsAgree(
        [cm('istio'), cm('istio-canary', 'rootNamespace: istio-system')],
        'istio-system'
      )
    ).toBe(true);
  });

  // Whether a running istiod still reads it is not always known
  // (SHARED_MESH_CONFIG), so a stopped revision's root keeps the root open.
  it('still compares the root of a revision scaled to zero', () => {
    const maps = [
      cm('istio-1-29', 'rootNamespace: old-root'),
      cm('istio-1-30', 'rootNamespace: istio-system'),
    ];
    expect(meshRootsAgree(maps, 'istio-system')).toBe(false);
    expect(meshRootsAgree(maps, 'istio-system', ['istio-1-29'])).toBe(false);
  });

  it('agrees when the stopped revision names the same root', () => {
    const maps = [
      cm('istio', 'rootNamespace: security'),
      cm('istio-1-30', 'rootNamespace: security'),
    ];
    expect(meshRootsAgree(maps, 'istio-system', ['istio'])).toBe(true);
  });

  // A running revision with no mesh config uses the control-plane namespace.
  it('compares the fallback root of a running revision without a mesh config', () => {
    const maps = [
      cm('istio', 'rootNamespace: istio-system'),
      cm('istio-1-30', 'rootNamespace: security'),
    ];
    expect(meshRootsAgree(maps, 'istio-system', ['istio'], ['istio-1-30', 'istio-1-31'])).toBe(
      false
    );
    expect(
      meshRootsAgree(
        [cm('istio-1-30', 'rootNamespace: security'), cm('istio-1-31')],
        'istio-system',
        [],
        ['istio-1-30', 'istio-1-31']
      )
    ).toBe(false);
    expect(
      meshRootsAgree(
        [cm('istio-1-30', 'rootNamespace: security')],
        'istio-system',
        [],
        ['istio-1-30']
      )
    ).toBe(true);
  });

  it('ignores ConfigMaps that are not mesh configs', () => {
    expect(
      meshRootsAgree(
        [cm('istio', 'rootNamespace: mesh-root'), cm('other', 'rootNamespace: elsewhere')],
        'istio-system'
      )
    ).toBe(true);
  });
});
