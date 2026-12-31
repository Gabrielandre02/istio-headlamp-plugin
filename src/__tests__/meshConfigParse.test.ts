import { describe, expect, it } from 'vitest';
import {
  agreedMeshRoot,
  meshDefaultMissingText,
  meshDefaultScopeText,
  meshExportTo,
  meshOutboundMode,
  meshRootNamespace,
  meshRootsAgree,
  meshRootVerdict,
  parseMeshConfig,
  pickMeshConfigMap,
  rootElsewhere,
  rootUnconfirmedWhy,
  sidecarOutboundMode,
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

  // DefaultMeshConfig (pkg/config/mesh/mesh.go) sets istio-system, and
  // istiod does not replace it with its own namespace.
  it('defaults to istio-system wherever istiod runs, as Istio does', () => {
    expect(meshRootNamespace({ trustDomain: 'a' })).toBe('istio-system');
    expect(meshRootNamespace({ rootNamespace: 'mesh-root' })).toBe('mesh-root');
  });
});

// A stale `istio` map beside a revision's own can name a different root, and
// pickMeshConfigMap would trust the stale one.
describe('meshRootsAgree', () => {
  it('agrees when one mesh config names the root', () => {
    expect(meshRootsAgree([cm('istio', 'rootNamespace: mesh-root')])).toBe(true);
  });

  it('agrees when the revisions name the same root, set or defaulted', () => {
    expect(
      meshRootsAgree([
        cm('istio', 'trustDomain: a'),
        cm('istio-canary', 'rootNamespace: istio-system'),
      ])
    ).toBe(true);
  });

  it('does not agree when a revision names another root', () => {
    expect(
      meshRootsAgree([
        cm('istio', 'trustDomain: a'),
        cm('istio-canary', 'rootNamespace: mesh-root'),
      ])
    ).toBe(false);
  });

  it('does not agree when a mesh config cannot be parsed', () => {
    expect(meshRootsAgree([cm('istio', 'rootNamespace: [')])).toBe(false);
  });

  // istiod runs on its defaults without one, so the default is the root.
  it('agrees when there is no mesh config at all', () => {
    expect(meshRootsAgree([cm('istio-ca-root-cert')])).toBe(true);
  });

  // The page shows the picked map's root. An `istio` map with no mesh config
  // gives the fallback, which a revision naming another root contradicts.
  it('disagrees when the picked map has no mesh config and a revision names a root', () => {
    expect(meshRootsAgree([cm('istio'), cm('istio-canary', 'rootNamespace: mesh-root')])).toBe(
      false
    );
  });

  it('agrees when the picked map has no mesh config and a revision names the fallback', () => {
    expect(meshRootsAgree([cm('istio'), cm('istio-canary', 'rootNamespace: istio-system')])).toBe(
      true
    );
  });

  // Whether a running istiod still reads it is not always known
  // (SHARED_MESH_CONFIG), so a stopped revision's root keeps the root open.
  it('still compares the root of a revision scaled to zero', () => {
    const maps = [
      cm('istio-1-29', 'rootNamespace: old-root'),
      cm('istio-1-30', 'rootNamespace: istio-system'),
    ];
    expect(meshRootsAgree(maps)).toBe(false);
    expect(meshRootsAgree(maps, ['istio-1-29'])).toBe(false);
  });

  it('agrees when the stopped revision names the same root', () => {
    const maps = [
      cm('istio', 'rootNamespace: security'),
      cm('istio-1-30', 'rootNamespace: security'),
    ];
    expect(meshRootsAgree(maps, ['istio'])).toBe(true);
  });

  // A running revision with no mesh config uses Istio's default root.
  it('compares the fallback root of a running revision without a mesh config', () => {
    const maps = [
      cm('istio', 'rootNamespace: istio-system'),
      cm('istio-1-30', 'rootNamespace: security'),
    ];
    expect(meshRootsAgree(maps, ['istio'], ['istio-1-30', 'istio-1-31'])).toBe(false);
    expect(
      meshRootsAgree(
        [cm('istio-1-30', 'rootNamespace: security'), cm('istio-1-31')],
        [],
        ['istio-1-30', 'istio-1-31']
      )
    ).toBe(false);
    expect(meshRootsAgree([cm('istio-1-30', 'rootNamespace: security')], [], ['istio-1-30'])).toBe(
      true
    );
  });

  it('ignores ConfigMaps that are not mesh configs', () => {
    expect(
      meshRootsAgree([
        cm('istio', 'rootNamespace: mesh-root'),
        cm('other', 'rootNamespace: elsewhere'),
      ])
    ).toBe(true);
  });
  // A shared map (SHARED_MESH_CONFIG) may set the root that a mesh config
  // leaves out, and it is not read.
  it('does not take the default root where a shared mesh config may set it', () => {
    expect(meshRootsAgree([cm('istio', 'trustDomain: a')], [], [], true)).toBe(false);
    expect(meshRootsAgree([cm('istio-1-30')], [], ['istio-1-30'], true)).toBe(false);
    expect(meshRootsAgree([cm('istio', 'rootNamespace: mesh-root')], [], [], true)).toBe(true);
  });
});

const HIDDEN_ISTIOD =
  'cluster settings limit the namespaces listed, and no running istiod is among them';
const NOT_FOUND = 'the namespace istiod runs in could not be found';
const NONE =
  'no istiod was found in any namespace (Istio is not installed, or its control plane runs elsewhere)';
const STOPPED = 'only istiods scaled to zero were found';
const UNREAD = 'istio-system, where another istiod may run, could not be read';

const source = {
  sourceName: 'istio',
  namespace: 'istio-system',
  where: 'known' as const,
  runningMeshConfigs: ['istio'],
  sharesMeshConfig: false,
  managed: false,
  elsewhere: [] as string[],
};

describe('meshDefaultMissingText', () => {
  const base = { ...source, sourceName: undefined, bySettings: false };
  const fromIstio = { ...base, sourceName: 'istio' };

  it('names a ConfigMap without defaults, or says none was found', () => {
    expect(meshDefaultMissingText(fromIstio)).toBe(
      "istio defines no meshConfig.defaultConfig, so proxies run with Istio's built-in defaults."
    );
    expect(meshDefaultMissingText(base)).toBe('No istio ConfigMap was found in istio-system.');
    expect(meshDefaultMissingText({ ...base, where: 'none' })).toBe(
      `No istio ConfigMap was found in istio-system; ${NONE}.`
    );
  });

  it('does not call a ConfigMap the settings hide missing', () => {
    expect(meshDefaultMissingText({ ...base, bySettings: true })).toBe(
      'Unknown — cluster settings limit the namespaces listed, so the istio ConfigMap in istio-system cannot be read.'
    );
  });

  // istio-system is then only the fallback, so no namespace is named.
  it('does not locate the ConfigMap when istiod was not found', () => {
    expect(meshDefaultMissingText({ ...base, bySettings: true, where: 'hidden' })).toBe(
      `Unknown — ${HIDDEN_ISTIOD}, so the istio ConfigMap cannot be located.`
    );
    expect(meshDefaultMissingText({ ...base, where: 'not-found' })).toBe(
      `Unknown — ${NOT_FOUND}, so the istio ConfigMap cannot be located.`
    );
  });

  // The fallback was read and no running istiod is in it; where the lookup
  // failed, what it says holds if istiod runs there.
  it('does not take a ConfigMap no running istiod is known to read as the mesh config', () => {
    const head = 'istio in istio-system defines no meshConfig.defaultConfig.';
    expect(meshDefaultMissingText({ ...fromIstio, where: 'hidden' })).toBe(
      `${head} Whether an istiod reads it is not known: ${HIDDEN_ISTIOD}.`
    );
    expect(meshDefaultMissingText({ ...fromIstio, where: 'none' })).toBe(
      `${head} Whether an istiod reads it is not known: ${NONE}.`
    );
    expect(meshDefaultMissingText({ ...fromIstio, where: 'stopped' })).toBe(
      `${head} Whether an istiod reads it is not known: ${STOPPED}.`
    );
    expect(meshDefaultMissingText({ ...fromIstio, where: 'not-found' })).toBe(
      `${head} If a running istiod in istio-system reads the istio ConfigMap, these settings reach its proxies; ${NOT_FOUND}.`
    );
  });

  // A shared map is merged under it and may set what it leaves out.
  it('allows for a shared mesh config', () => {
    expect(meshDefaultMissingText({ ...fromIstio, sharesMeshConfig: true })).toBe(
      "istio defines no meshConfig.defaultConfig, so proxies run with Istio's built-in defaults, unless a shared mesh config sets one."
    );
  });
});

describe('meshDefaultScopeText', () => {
  const everyProxy =
    'These apply to every proxy in the mesh unless a ProxyConfig below overrides them.';

  it('applies the defaults mesh-wide only from where istiod runs', () => {
    expect(meshDefaultScopeText(source)).toBe(everyProxy);
    expect(meshDefaultScopeText({ ...source, where: 'not-found' })).toBe(
      `If a running istiod in istio-system reads the istio ConfigMap, these settings reach its proxies; ${NOT_FOUND}.`
    );
    expect(meshDefaultScopeText({ ...source, where: 'hidden' })).toBe(
      `Whether an istiod reads it is not known: ${HIDDEN_ISTIOD}.`
    );
  });

  // pilot/pkg/bootstrap/mesh.go: each revision's istiod reads istio-<rev>.
  it('applies them to one revision where several run', () => {
    expect(meshDefaultScopeText({ ...source, runningMeshConfigs: ['istio', 'istio-canary'] })).toBe(
      'These apply to the proxies of the revision that reads istio unless a ProxyConfig below overrides them; another running revision reads istio-canary.'
    );
    expect(
      meshDefaultScopeText({ ...source, runningMeshConfigs: ['istio', 'istio-a', 'istio-b'] })
    ).toBe(
      'These apply to the proxies of the revision that reads istio unless a ProxyConfig below overrides them; other running revisions read istio-a, istio-b.'
    );
  });

  // A leftover istio map that no running istiod reads as its own.
  it('does not apply a map no running istiod reads as its own', () => {
    expect(meshDefaultScopeText({ ...source, runningMeshConfigs: ['istio-1-30'] })).toBe(
      'No running istiod reads it as its own mesh config; the running one reads istio-1-30.'
    );
    expect(
      meshDefaultScopeText({
        ...source,
        runningMeshConfigs: ['istio-1-30'],
        sharesMeshConfig: true,
      })
    ).toBe(
      'No running istiod reads it as its own mesh config; the running one reads istio-1-30, which may merge it in as a shared mesh config.'
    );
  });

  // Another istiod may run in istio-system, which was not read.
  it('narrows them to the istiod found where istio-system was not read', () => {
    expect(meshDefaultScopeText({ ...source, where: 'istio-system-unread' })).toBe(
      `These apply to the proxies of the istiod in istio-system unless a ProxyConfig below overrides them; ${UNREAD}.`
    );
  });
});

describe('which proxies the defaults reach', () => {
  // A managed control plane reads the mesh config of its own channel.
  it('does not apply a map to a managed control plane', () => {
    expect(meshDefaultScopeText({ ...source, runningMeshConfigs: [], managed: true })).toBe(
      'Whether the managed control plane reads it is not known.'
    );
  });

  // An istiod in another namespace reads its own mesh config.
  it('narrows them to the istiod in its namespace where another runs elsewhere', () => {
    expect(meshDefaultScopeText({ ...source, elsewhere: ['istio-canary'] })).toBe(
      'These apply to the proxies of the istiod in istio-system unless a ProxyConfig below overrides them; istiod also runs in istio-canary, which reads its own mesh config.'
    );
  });

  // istio-system was read and runs no istiod; the rest could not be read.
  it('does not condition them on an istiod known not to run there', () => {
    expect(meshDefaultScopeText({ ...source, where: 'not-in-istio-system' })).toBe(
      'Whether an istiod reads it is not known: no running istiod is in istio-system, and the other namespaces could not all be read.'
    );
  });
});

describe('agreedMeshRoot', () => {
  it('gives the root the mesh configs agree on, or nothing', () => {
    expect(agreedMeshRoot([cm('istio', 'rootNamespace: mesh-root')])).toBe('mesh-root');
    expect(agreedMeshRoot([cm('istio-ca-root-cert')])).toBe('istio-system');
    expect(
      agreedMeshRoot([cm('istio', 'trustDomain: a'), cm('istio-canary', 'rootNamespace: x')])
    ).toBeUndefined();
  });
});

// A ConfigMap of the namespace an istiod runs in.
const inNs = (namespace: string, name: string, mesh?: string) => ({
  ...cm(name, mesh),
  metadata: { name, namespace },
});
const reader = (namespace: string, running = ['istio'], shared = false) => ({
  namespace,
  stopped: [],
  running,
  shared,
});

describe('rootElsewhere', () => {
  it('keeps nothing open with no istiod elsewhere', () => {
    expect(rootElsewhere('istio-system', [], null)).toEqual({
      unread: [],
      unreadIstiods: 0,
      differ: [],
    });
  });

  // Each istiod reads the mesh config of its own namespace.
  it('settles when the istiod elsewhere takes the same root, set or defaulted', () => {
    const others = [reader('istio-ops'), reader('istio-edge')];
    const maps = [
      inNs('istio-ops', 'istio', 'rootNamespace: istio-system'),
      inNs('istio-edge', 'istio-ca-root-cert'),
    ];
    expect(rootElsewhere('istio-system', others, maps)).toEqual({
      unread: [],
      unreadIstiods: 0,
      differ: [],
    });
  });

  it('names the istiod elsewhere that takes another root', () => {
    const maps = [
      inNs('istio-system', 'istio', 'rootNamespace: istio-system'),
      inNs('istio-ops', 'istio', 'rootNamespace: ops-root'),
    ];
    expect(rootElsewhere('istio-system', [reader('istio-ops')], maps)).toEqual({
      unread: [],
      unreadIstiods: 0,
      differ: [{ namespace: 'istio-ops', root: 'ops-root', several: false }],
    });
    // Two revisions there take it together.
    expect(
      rootElsewhere(
        'istio-system',
        [reader('istio-ops', ['istio', 'istio-canary'])],
        [
          inNs('istio-ops', 'istio', 'rootNamespace: ops-root'),
          inNs('istio-ops', 'istio-canary', 'rootNamespace: ops-root'),
        ]
      ).differ
    ).toEqual([{ namespace: 'istio-ops', root: 'ops-root', several: true }]);
  });

  // Its own revisions disagree, or a shared mesh config may set the root.
  it('names the istiod elsewhere whose root is not known', () => {
    const maps = [
      inNs('istio-ops', 'istio', 'trustDomain: a'),
      inNs('istio-ops', 'istio-canary', 'rootNamespace: x'),
    ];
    expect(rootElsewhere('istio-system', [reader('istio-ops')], maps).differ).toEqual([
      { namespace: 'istio-ops', root: undefined, several: false },
    ]);
    expect(
      rootElsewhere(
        'istio-system',
        [reader('istio-ops', ['istio'], true)],
        [inNs('istio-ops', 'istio', 'trustDomain: a')]
      ).differ
    ).toEqual([{ namespace: 'istio-ops', root: undefined, several: false }]);
  });

  it('keeps every namespace elsewhere open when no ConfigMaps came back', () => {
    expect(rootElsewhere('istio-system', [reader('a'), reader('b')], null)).toEqual({
      unread: ['a', 'b'],
      unreadIstiods: 2,
      differ: [],
    });
  });

  // One namespace failing says nothing of what another one's mesh config says.
  it('still compares the namespaces that were read beside one that was not', () => {
    const maps = [inNs('istio-ops', 'istio', 'rootNamespace: ops-root')];
    expect(
      rootElsewhere('istio-system', [reader('istio-edge'), reader('istio-ops')], maps, [
        'istio-edge',
      ])
    ).toEqual({
      unread: ['istio-edge'],
      unreadIstiods: 1,
      differ: [{ namespace: 'istio-ops', root: 'ops-root', several: false }],
    });
  });
});

describe('meshRootVerdict', () => {
  const others = [reader('istio-ops')];
  const verdict = (
    state: 'loading' | 'complete' | 'partial' | 'unreadable',
    maps: ReturnType<typeof inNs>[] | null,
    own = true,
    agree = true
  ) =>
    meshRootVerdict({
      own,
      agree,
      namespace: 'istio-system',
      root: 'istio-system',
      where: 'known',
      others,
      readOf: () => state,
      configMaps: maps,
    });
  const same = [inNs('istio-ops', 'istio', 'rootNamespace: istio-system')];
  const other = [inNs('istio-ops', 'istio', 'rootNamespace: ops-root')];

  it('waits, unconfirmed, while another namespace is still being read', () => {
    expect(verdict('loading', null)).toMatchObject({ rootVerified: false, rootLoading: true });
    // Even with what arrived: it may be one cluster's answer of several.
    expect(verdict('loading', same)).toMatchObject({ rootVerified: false, rootLoading: true });
  });

  it('confirms the root once every istiod elsewhere takes it', () => {
    expect(verdict('complete', same)).toMatchObject({ rootVerified: true, rootLoading: false });
    expect(verdict('complete', same).rootCandidates).toBeUndefined();
  });

  it('names an unread namespace, never confirming the root', () => {
    for (const state of ['partial', 'unreadable'] as const) {
      expect(verdict(state, same)).toMatchObject({
        rootVerified: false,
        rootLoading: false,
        rootWhy: 'another istiod runs in istio-ops, and its mesh config could not be read',
      });
      // The root another istiod takes is not known, so neither are the candidates.
      expect(verdict(state, same).rootCandidates).toBeUndefined();
    }
  });

  it('names the root an istiod elsewhere takes, and gives both as candidates', () => {
    expect(verdict('complete', other)).toMatchObject({
      rootVerified: false,
      rootLoading: false,
      rootWhy: 'the istiod in istio-ops takes ops-root as the root',
      rootCandidates: ['istio-system', 'ops-root'],
    });
  });

  it('gives no candidates when another root is possible but not named', () => {
    const unparsed = [inNs('istio-ops', 'istio', '\tnot: [valid')];
    expect(verdict('complete', unparsed).rootCandidates).toBeUndefined();
  });

  it('does not look elsewhere when the control-plane namespace was not read', () => {
    expect(verdict('loading', null, false)).toMatchObject({
      rootVerified: false,
      rootLoading: false,
      rootElsewhere: { unread: [], differ: [] },
    });
  });

  // Its revisions disagree: the root is open at once, and the other
  // namespaces that answered are named beside that.
  it('still names the namespaces elsewhere when the revisions here disagree', () => {
    const own =
      'the mesh configs in istio-system disagree, one cannot be parsed, or a shared one may set the root';
    expect(verdict('unreadable', null, true, false)).toMatchObject({
      rootVerified: false,
      rootLoading: false,
      rootWhy: `${own}; another istiod runs in istio-ops, and its mesh config could not be read`,
    });
    expect(verdict('complete', other, true, false).rootWhy).toBe(
      `${own}; the istiod in istio-ops takes ops-root as the root`
    );
    // One still loading is not called unread, and does not hold the verdict.
    expect(verdict('loading', null, true, false)).toMatchObject({
      rootLoading: false,
      rootWhy: own,
    });
    expect(verdict('complete', other, true, false).rootCandidates).toBeUndefined();
  });
});

describe('rootUnconfirmedWhy', () => {
  it('names the istiods elsewhere that keep the root open', () => {
    expect(rootUnconfirmedWhy('known', { unread: ['istio-ops'], differ: [] })).toBe(
      'another istiod runs in istio-ops, and its mesh config could not be read'
    );
    // Two revisions run in the one namespace that could not be read.
    expect(
      rootUnconfirmedWhy('known', { unread: ['istio-ops'], unreadIstiods: 2, differ: [] })
    ).toBe('other istiods run in istio-ops, and their mesh configs could not be read');
    expect(rootUnconfirmedWhy('known', { unread: ['a', 'b', 'c'], differ: [] })).toBe(
      'other istiods run in a, b and c, and their mesh configs could not be read'
    );
    expect(
      rootUnconfirmedWhy('known', {
        unread: [],
        differ: [
          { namespace: 'istio-ops', root: 'ops-root', several: false },
          { namespace: 'istio-edge', root: undefined, several: false },
          { namespace: 'istio-blue', root: 'blue-root', several: true },
        ],
      })
    ).toBe(
      'the istiod in istio-ops takes ops-root as the root; the istiod in istio-edge may take another root: a mesh config there cannot be parsed, the mesh configs there disagree, or a shared one may set it; the istiods in istio-blue take blue-root as the root'
    );
    // Only where istiod's own namespace is known; and nothing open falls back.
    expect(rootUnconfirmedWhy('hidden', { unread: ['a'], differ: [] })).toBe(HIDDEN_ISTIOD);
    expect(rootUnconfirmedWhy('known', { unread: [], differ: [] })).toBe(
      'mesh config not readable, its revisions disagree, or a shared mesh config may set the root'
    );
  });

  it('gives why the namespace istiod runs in, or its mesh config, is not known', () => {
    expect(rootUnconfirmedWhy('hidden')).toBe(HIDDEN_ISTIOD);
    expect(rootUnconfirmedWhy('not-found')).toBe(NOT_FOUND);
    expect(rootUnconfirmedWhy('none')).toBe(NONE);
    expect(rootUnconfirmedWhy('stopped')).toBe(STOPPED);
    expect(rootUnconfirmedWhy('istio-system-unread')).toBe(UNREAD);
    expect(rootUnconfirmedWhy('istio-system-hidden')).toBe(
      'cluster settings limit the namespaces listed, and istio-system, where another istiod may run, is not among them'
    );
    expect(rootUnconfirmedWhy('known')).toBe(
      'mesh config not readable, its revisions disagree, or a shared mesh config may set the root'
    );
  });
});

describe('meshOutboundMode', () => {
  it("takes the mesh's policy", () => {
    expect(meshOutboundMode({ outboundTrafficPolicy: { mode: 'REGISTRY_ONLY' } })).toBe(
      'REGISTRY_ONLY'
    );
  });

  it("falls back to Istio's ALLOW_ANY", () => {
    expect(meshOutboundMode({})).toBe('ALLOW_ANY');
    expect(meshOutboundMode({ outboundTrafficPolicy: {} })).toBe('ALLOW_ANY');
  });
});

describe('meshExportTo', () => {
  const mesh = {
    defaultVirtualServiceExportTo: ['.'],
    defaultDestinationRuleExportTo: ['istio-system'],
    defaultServiceExportTo: ['.', 'shared'],
  };

  it("takes the mesh's default for each kind", () => {
    expect(meshExportTo(mesh, 'VirtualService')).toEqual(['.']);
    expect(meshExportTo(mesh, 'DestinationRule')).toEqual(['istio-system']);
    expect(meshExportTo(mesh, 'ServiceEntry')).toEqual(['.', 'shared']);
  });

  it('falls back to every namespace', () => {
    expect(meshExportTo({}, 'VirtualService')).toEqual(['*']);
    expect(meshExportTo({ defaultServiceExportTo: [] }, 'ServiceEntry')).toEqual(['*']);
  });
});

describe('sidecarOutboundMode', () => {
  it("is the Sidecar's mode, REGISTRY_ONLY when it sets the policy with no mode", () => {
    expect(sidecarOutboundMode({ mode: 'ALLOW_ANY' })).toBe('ALLOW_ANY');
    expect(sidecarOutboundMode({})).toBe('REGISTRY_ONLY');
    expect(sidecarOutboundMode(undefined)).toBeUndefined();
  });
});
