/**
 * Reading Istio's mesh config: which ConfigMap holds it, and what it says.
 *
 * Kept free of Headlamp and React imports so the rules can be tested without a
 * cluster or a browser; the hook in ./meshConfig.ts wires it to the API.
 */
import yaml from 'js-yaml';
import type { ListState } from './access';
import type { IstiodWhere, MeshConfigReaders } from './controlPlaneParse';
import { ISTIO_SYSTEM_NAMESPACE } from './labels';
import { ISTIOD_LIMITED_BY_SETTINGS, LIMITED_BY_SETTINGS } from './readScope';

export interface MeshDefaultConfig {
  concurrency?: number;
  discoveryAddress?: string;
  holdApplicationUntilProxyStarts?: boolean;
  terminationDrainDuration?: string;
  image?: Record<string, unknown>;
  proxyMetadata?: Record<string, string>;
  tracing?: Record<string, unknown>;
  [key: string]: unknown;
}

/**
 * Istio stores its mesh config in `istio-system/istio`, or in
 * `istio-<revision>` on a revisioned install. Pick the unrevisioned one first
 * and fall back to whichever revisioned ConfigMap carries a mesh config,
 * skipping those of revisions scaled to zero (`stopped`, which can include
 * `istio`), since no running istiod reads them.
 *
 * Split from the hook so the selection rule can be tested without a cluster.
 */
export function pickMeshConfigMap<T extends { metadata: { name: string }; jsonData?: any }>(
  configMaps: T[],
  stopped: string[] = []
): T | undefined {
  const candidates = withoutStopped(configMaps, stopped);
  return (
    candidates.find(cm => cm.metadata.name === 'istio') ??
    candidates.find(cm => /^istio-[0-9a-z-]+$/.test(cm.metadata.name) && cm.jsonData?.data?.mesh)
  );
}

/** Drops the mesh configs of revisions scaled to zero (`stoppedMeshConfigNames`). */
function withoutStopped<T extends { metadata: { name: string } }>(
  configMaps: T[],
  stopped: string[]
): T[] {
  return stopped.length === 0
    ? configMaps
    : configMaps.filter(cm => !stopped.includes(cm.metadata.name));
}

/** Parses the `mesh` key of that ConfigMap; undefined when it is unusable. */
export function parseMeshConfig(raw: string | undefined): Record<string, unknown> | undefined {
  if (!raw) return undefined;
  try {
    const parsed = yaml.load(raw);
    return parsed && typeof parsed === 'object' ? (parsed as Record<string, unknown>) : undefined;
  } catch {
    return undefined;
  }
}

/**
 * The namespace mesh-wide policies live in: the mesh config's `rootNamespace`,
 * or Istio's default, `istio-system`, wherever istiod runs
 * (`DefaultMeshConfig`, pkg/config/mesh/mesh.go). The istiod chart writes
 * `meshConfig.rootNamespace`, else `global.istioNamespace`, itself
 * `istio-system` by default, and plenty of installs set it otherwise.
 */
export function meshRootNamespace(meshConfig: Record<string, unknown> | undefined): string {
  const root = meshConfig?.rootNamespace;
  return typeof root === 'string' && root ? root : ISTIO_SYSTEM_NAMESPACE;
}

/**
 * Whether the mesh root can be read from these ConfigMaps without guessing.
 * A revisioned install keeps a mesh config per revision, and a stale one can
 * outlive its control plane, so {@link pickMeshConfigMap} may not pick the one
 * the running istiod reads. When the candidates name different roots, or one
 * of them cannot be parsed, which root applies is not known. Every mesh
 * config is compared, those of revisions scaled to zero included: whether an
 * istiod still reads one is not always known (`SHARED_MESH_CONFIG`), and
 * leaving one out can only turn an open root into a confirmed one. A running
 * revision (`running`) whose ConfigMap is missing or has no mesh config uses
 * Istio's default, so that root is compared too.
 *
 * Where a running istiod merges in a shared mesh config (`shared`), one that
 * sets no root may take it from there, which is not read, so it is not known.
 * The root shown comes from the picked ConfigMap, which skips `stopped` ones
 * and can be an `istio` one with no mesh config, and it is compared too.
 */
export function meshRootsAgree<T extends { metadata: { name: string }; jsonData?: any }>(
  configMaps: T[],
  stopped: string[] = [],
  running: string[] = [],
  shared = false
): boolean {
  return agreedMeshRoot(configMaps, stopped, running, shared) !== undefined;
}

/** The root the mesh configs agree on ({@link meshRootsAgree}), or undefined. */
export function agreedMeshRoot<T extends { metadata: { name: string }; jsonData?: any }>(
  configMaps: T[],
  stopped: string[] = [],
  running: string[] = [],
  shared = false
): string | undefined {
  const roots = new Set<string>();
  // A mesh config that sets no root: Istio's default, or the shared one's.
  const unset = () => {
    if (shared) return false;
    roots.add(ISTIO_SYSTEM_NAMESPACE);
    return true;
  };
  const add = (parsed: Record<string, unknown> | undefined) =>
    typeof parsed?.rootNamespace === 'string' && parsed.rootNamespace
      ? (roots.add(parsed.rootNamespace), true)
      : unset();
  for (const cm of configMaps) {
    const raw = cm.jsonData?.data?.mesh;
    if (!raw || !(cm.metadata.name === 'istio' || /^istio-[0-9a-z-]+$/.test(cm.metadata.name))) {
      continue;
    }
    const parsed = parseMeshConfig(raw);
    if (!parsed || !add(parsed)) return undefined;
  }
  for (const name of running) {
    const cm = configMaps.find(c => c.metadata.name === name);
    if (!cm?.jsonData?.data?.mesh && !unset()) return undefined;
  }
  const picked = pickMeshConfigMap(configMaps, stopped);
  if (!add(parseMeshConfig(picked?.jsonData?.data?.mesh))) return undefined;
  return roots.size === 1 ? [...roots][0] : undefined;
}

/**
 * The other namespaces a running istiod was found in that keep `root` from
 * being confirmed. Each of them reads the mesh config of its own namespace,
 * which can set another root for its proxies, so the root is one only when
 * all of them agree on it.
 */
export interface RootElsewhere {
  /** Their ConfigMaps could not be read (403, 5xx, or the cluster settings). */
  unread: string[];
  /** The running revisions in `unread`, for the wording; unset counts one each. */
  unreadIstiods?: number;
  /**
   * Their mesh configs name another root, or may (`root` unset): see
   * {@link agreedMeshRoot}. `several` when more than one revision runs there.
   */
  differ: { namespace: string; root?: string; several: boolean }[];
}

/**
 * Which of `others` keep `root` open: those whose ConfigMaps were not read
 * (`configMaps` null, or listed in `unread`), and those whose mesh configs do
 * not agree on `root`. One namespace failing says nothing of the others.
 */
export function rootElsewhere<
  T extends { metadata: { name: string; namespace?: string }; jsonData?: any }
>(
  root: string,
  others: MeshConfigReaders[],
  configMaps: T[] | null,
  unread: readonly string[] = []
): RootElsewhere {
  const isRead = (o: MeshConfigReaders) => configMaps !== null && !unread.includes(o.namespace);
  const differ = others.filter(isRead).flatMap(o => {
    const here = (configMaps ?? []).filter(cm => cm.metadata.namespace === o.namespace);
    const theirs = agreedMeshRoot(here, o.stopped, o.running, o.shared);
    return theirs === root
      ? []
      : [{ namespace: o.namespace, root: theirs, several: o.running.length > 1 }];
  });
  const unreadOnes = others.filter(o => !isRead(o));
  return {
    unread: unreadOnes.map(o => o.namespace),
    unreadIstiods: unreadOnes.reduce((n, o) => n + Math.max(1, o.running.length), 0),
    differ,
  };
}

/** How far the mesh root is known, all istiods found counted. */
export interface MeshRootVerdict {
  rootVerified: boolean;
  /** The root waits for the ConfigMaps of the namespaces in `others`. */
  rootLoading: boolean;
  rootElsewhere: RootElsewhere;
  /** Why the root is not confirmed, for "… not confirmed (<why>)" (`rootUnconfirmedWhy`). */
  rootWhy: string;
  /**
   * Set when the root is not confirmed only because istiods disagree on it,
   * and every root they take is known: no other namespace is the root, so a
   * policy there keeps its namespace scope.
   */
  rootCandidates?: string[];
}

/**
 * The mesh root once the other namespaces' mesh configs are counted. `own`
 * says whether the control-plane namespace was read (istiod lookup answered,
 * ConfigMaps listed), and `agree` whether its revisions take `root` together;
 * `readOf` how far each other namespace's ConfigMaps were read, and
 * `configMaps` what they hold. Until every one of them has answered the root
 * is loading, so no confirmed root flashes before an istiod elsewhere turns
 * out to take another. Where the revisions here already disagree the root is
 * open at once, and the other namespaces are named once their cluster has
 * answered for every namespace, or at once if they failed.
 */
export function meshRootVerdict<
  T extends { metadata: { name: string; namespace?: string }; jsonData?: any }
>(input: {
  own: boolean;
  agree: boolean;
  /** The control-plane namespace, read on its own. */
  namespace: string;
  root: string;
  where: IstiodWhere;
  others: MeshConfigReaders[];
  readOf: (namespace: string) => ListState;
  configMaps: T[] | null;
}): MeshRootVerdict {
  const { own, agree, namespace, root, where, others, readOf, configMaps } = input;
  const open: RootElsewhere = { unread: [], differ: [] };
  if (!own) {
    return {
      rootVerified: false,
      rootLoading: false,
      rootElsewhere: open,
      rootWhy: rootUnconfirmedWhy(where),
    };
  }
  const states = others.map(o => readOf(o.namespace));
  const answered = others.filter((_, i) => states[i] !== 'loading');
  const unread = others.filter((_, i) => states[i] !== 'complete').map(o => o.namespace);
  if (!agree) {
    // Only those that answered: one still loading is neither read nor not.
    const elsewhere = rootElsewhere(root, answered, configMaps, unread);
    return {
      rootVerified: false,
      rootLoading: false,
      rootElsewhere: elsewhere,
      // Read, so only how they disagree is open, not whether they were read.
      rootWhy: [
        `the mesh configs in ${namespace} disagree, one cannot be parsed, or a shared one may set the root`,
        elsewhereWhy(elsewhere),
      ]
        .filter(Boolean)
        .join('; '),
    };
  }
  if (answered.length < others.length) {
    return {
      rootVerified: false,
      rootLoading: true,
      rootElsewhere: open,
      rootWhy: rootUnconfirmedWhy(where),
    };
  }
  const elsewhere = rootElsewhere(root, others, configMaps, unread);
  const settled = elsewhere.unread.length === 0 && elsewhere.differ.length === 0;
  const known = elsewhere.unread.length === 0 && elsewhere.differ.every(d => d.root);
  return {
    rootVerified: settled,
    rootLoading: false,
    rootElsewhere: elsewhere,
    rootWhy: rootUnconfirmedWhy(where, elsewhere),
    ...(!settled && known
      ? { rootCandidates: [...new Set([root, ...elsewhere.differ.map(d => d.root!)])] }
      : {}),
  };
}

/** The namespaces in `found`, as "a", "a and b" or "a, b and c". */
function namesOf(found: string[]): string {
  return found.length < 2
    ? found.join('')
    : `${found.slice(0, -1).join(', ')} and ${found[found.length - 1]}`;
}

/** Why another istiod keeps the root open, for {@link rootUnconfirmedWhy}. */
function elsewhereWhy(elsewhere: RootElsewhere): string | undefined {
  const { unread, differ } = elsewhere;
  const reasons = [
    unread.length > 0 &&
      ((elsewhere.unreadIstiods ?? unread.length) === 1
        ? `another istiod runs in ${unread[0]}, and its mesh config could not be read`
        : `other istiods run in ${namesOf(unread)}, and their mesh configs could not be read`),
    ...differ.map(d => {
      const who = d.several ? `the istiods in ${d.namespace}` : `the istiod in ${d.namespace}`;
      return d.root
        ? `${who} ${d.several ? 'take' : 'takes'} ${d.root} as the root`
        : `${who} may take another root: a mesh config there cannot be parsed, the mesh configs there disagree, or a shared one may set it`;
    }),
  ].filter(Boolean);
  return reasons.length ? reasons.join('; ') : undefined;
}

/** Why the namespace istiod runs in, and the mesh config read from it, is not known. */
export function istiodWhereWhy(where: Exclude<IstiodWhere, 'known'>): string {
  switch (where) {
    case 'hidden':
      return ISTIOD_LIMITED_BY_SETTINGS;
    case 'istio-system-hidden':
      return `${LIMITED_BY_SETTINGS}, and istio-system, where another istiod may run, is not among them`;
    case 'istio-system-unread':
      return 'istio-system, where another istiod may run, could not be read';
    case 'stopped':
      return 'only istiods scaled to zero were found';
    case 'not-in-istio-system':
      return 'no running istiod is in istio-system, and the other namespaces could not all be read';
    case 'not-found':
      return 'the namespace istiod runs in could not be found';
    case 'none':
      return 'no istiod was found in any namespace (Istio is not installed, or its control plane runs elsewhere)';
  }
}

/**
 * Why the mesh root namespace is not confirmed, for "… not confirmed (<why>)".
 * Where istiod's namespace is known, an istiod in another namespace may take
 * another root (`elsewhere`), or else its mesh config was not readable, its
 * revisions disagree on the root, or a shared one may set it.
 */
export function rootUnconfirmedWhy(where: IstiodWhere, elsewhere?: RootElsewhere): string {
  if (where !== 'known') return istiodWhereWhy(where);
  return (
    (elsewhere && elsewhereWhy(elsewhere)) ??
    'mesh config not readable, its revisions disagree, or a shared mesh config may set the root'
  );
}

/** The ConfigMap shown on Proxy Configs, and what is known of who reads it. */
export interface MeshDefaultSource {
  sourceName: string;
  namespace: string;
  where: IstiodWhere;
  /** The mesh configs the running istiods read (`runningMeshConfigNames`). */
  runningMeshConfigs: string[];
  /** A running istiod merges in a shared mesh config (`sharesMeshConfig`). */
  sharesMeshConfig: boolean;
  /** A managed control plane serves the cluster and no istiod was found. */
  managed: boolean;
  /** Other namespaces a running istiod was found in, each reading its own mesh config. */
  elsewhere: string[];
}

/**
 * Whose proxies the ConfigMap shown configures, and what qualifies that, or
 * why that is not known. A running istiod reads it where its namespace is
 * known; it reaches every proxy unless other revisions, or istiods in other
 * namespaces, run with their own (`istio-<rev>`, pilot/pkg/bootstrap/mesh.go),
 * and only the istiod in that namespace's where istio-system was not read.
 * One that no running istiod reads as its own, a leftover or one merged in
 * under another, reaches none as is; which one a managed control plane reads
 * is not shown.
 */
function readersOf(
  found: MeshDefaultSource
): { proxies: string; note: string } | { caveat: string } {
  const { sourceName, namespace, where, runningMeshConfigs: running, elsewhere } = found;
  if (where === 'not-found') {
    return {
      caveat: `If a running istiod in ${namespace} reads the ${sourceName} ConfigMap, these settings reach its proxies; ${istiodWhereWhy(
        where
      )}.`,
    };
  }
  if (where !== 'known' && where !== 'istio-system-hidden' && where !== 'istio-system-unread') {
    return { caveat: `Whether an istiod reads it is not known: ${istiodWhereWhy(where)}.` };
  }
  if (found.managed) {
    return { caveat: 'Whether the managed control plane reads it is not known.' };
  }
  if (running.length > 0 && !running.includes(sourceName)) {
    const merged = found.sharesMeshConfig ? ', which may merge it in as a shared mesh config' : '';
    return {
      caveat: `No running istiod reads it as its own mesh config; ${
        running.length === 1 ? 'the running one reads' : 'the running ones read'
      } ${running.join(', ')}${merged}.`,
    };
  }
  const others = running.filter(name => name !== sourceName);
  const scoped = where !== 'known' || elsewhere.length > 0;
  const proxies =
    others.length > 0
      ? `the proxies of the revision${scoped ? ` in ${namespace}` : ''} that reads ${sourceName}`
      : scoped
      ? `the proxies of the istiod in ${namespace}`
      : 'every proxy in the mesh';
  const notes = [
    others.length > 0 &&
      `${
        others.length === 1 ? 'another running revision reads' : 'other running revisions read'
      } ${others.join(', ')}`,
    elsewhere.length > 0 &&
      `istiod also runs in ${elsewhere.join(', ')}, which ${
        elsewhere.length === 1 ? 'reads its' : 'read their'
      } own mesh config`,
    where !== 'known' && istiodWhereWhy(where),
  ].filter(Boolean);
  return { proxies, note: notes.map(n => `; ${n}`).join('') };
}

/**
 * What the Proxy Configs page says when it has no `meshConfig.defaultConfig`
 * to show: the ConfigMap defines none, was not found, or could not be read
 * because the cluster settings hide it or istiod's namespace is not known.
 */
export function meshDefaultMissingText(
  found: Omit<MeshDefaultSource, 'sourceName'> & {
    sourceName?: string;
    /** Only the cluster settings kept the ConfigMaps in `namespace` from being read. */
    bySettings: boolean;
  }
): string {
  const { sourceName, namespace, where } = found;
  if (sourceName) {
    const readers = readersOf({ ...found, sourceName });
    const at = where === 'known' ? '' : ` in ${namespace}`;
    const head = `${sourceName}${at} defines no meshConfig.defaultConfig`;
    if ('caveat' in readers) return `${head}. ${readers.caveat}`;
    const proxies = readers.proxies === 'every proxy in the mesh' ? 'proxies' : readers.proxies;
    const shared = found.sharesMeshConfig ? ', unless a shared mesh config sets one' : '';
    return `${head}, so ${proxies} run with Istio's built-in defaults${shared}${readers.note}.`;
  }
  if (where === 'hidden' || where === 'not-found') {
    return `Unknown — ${istiodWhereWhy(where)}, so the istio ConfigMap cannot be located.`;
  }
  if (found.bySettings) {
    return `Unknown — ${LIMITED_BY_SETTINGS}, so the istio ConfigMap in ${namespace} cannot be read.`;
  }
  if (where === 'stopped' || where === 'none' || where === 'not-in-istio-system') {
    return `No istio ConfigMap was found in ${namespace}; ${istiodWhereWhy(where)}.`;
  }
  return `No istio ConfigMap was found in ${namespace}.`;
}

/** What the Proxy Configs page says the mesh defaults it shows apply to. */
export function meshDefaultScopeText(found: MeshDefaultSource): string {
  const readers = readersOf(found);
  if ('caveat' in readers) return readers.caveat;
  return `These apply to ${readers.proxies} unless a ProxyConfig below overrides them${readers.note}.`;
}

/**
 * The outbound traffic policy a Sidecar sets, or undefined when it sets none.
 * Set with no mode, it is the enum's zero, REGISTRY_ONLY (sidecar.proto).
 */
export function sidecarOutboundMode(policy: { mode?: string } | undefined): string | undefined {
  return policy ? policy.mode ?? 'REGISTRY_ONLY' : undefined;
}

/**
 * The outbound traffic policy of a Sidecar that sets none: the mesh's, else
 * Istio's own ALLOW_ANY (pilot/pkg/model/sidecar.go).
 */
export function meshOutboundMode(mesh: Record<string, unknown>): string {
  const policy = mesh.outboundTrafficPolicy as { mode?: string } | undefined;
  return policy?.mode ?? 'ALLOW_ANY';
}

const DEFAULT_EXPORT_TO = {
  VirtualService: 'defaultVirtualServiceExportTo',
  DestinationRule: 'defaultDestinationRuleExportTo',
  ServiceEntry: 'defaultServiceExportTo',
} as const;

/**
 * The exportTo of a resource that sets none: the mesh's default for its kind,
 * else every namespace (pilot/pkg/model/push_context.go).
 */
export function meshExportTo(
  mesh: Record<string, unknown>,
  kind: keyof typeof DEFAULT_EXPORT_TO
): string[] {
  const value = mesh[DEFAULT_EXPORT_TO[kind]];
  return Array.isArray(value) && value.length > 0 ? (value as string[]) : ['*'];
}
