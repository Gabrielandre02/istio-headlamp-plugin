/**
 * Reading Istio's mesh config: which ConfigMap holds it, and what it says.
 *
 * Kept free of Headlamp and React imports so the rules can be tested without a
 * cluster or a browser; the hook in ./meshConfig.ts wires it to the API.
 */
import yaml from 'js-yaml';
import type { IstiodWhere } from './controlPlaneParse';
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
    if (!parsed || !add(parsed)) return false;
  }
  for (const name of running) {
    const cm = configMaps.find(c => c.metadata.name === name);
    if (!cm?.jsonData?.data?.mesh && !unset()) return false;
  }
  const picked = pickMeshConfigMap(configMaps, stopped);
  if (!add(parseMeshConfig(picked?.jsonData?.data?.mesh))) return false;
  return roots.size <= 1;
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
 * Where istiod's namespace is known, its mesh config was not readable, its
 * revisions disagree on the root, or a shared one may set it.
 */
export function rootUnconfirmedWhy(where: IstiodWhere): string {
  return where === 'known'
    ? 'mesh config not readable, its revisions disagree, or a shared mesh config may set the root'
    : istiodWhereWhy(where);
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
