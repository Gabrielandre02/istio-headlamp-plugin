/**
 * Reading Istio's mesh config: which ConfigMap holds it, and what it says.
 *
 * Kept free of Headlamp and React imports so the rules can be tested without a
 * cluster or a browser; the hook in ./meshConfig.ts wires it to the API.
 */
import yaml from 'js-yaml';
import { ISTIO_SYSTEM_NAMESPACE } from './labels';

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
 * The namespace mesh-wide policies live in. Istio defaults it to the
 * control-plane namespace unless meshConfig says otherwise, and plenty of
 * installs do say otherwise.
 */
export function meshRootNamespace(
  meshConfig: Record<string, unknown> | undefined,
  fallback: string = ISTIO_SYSTEM_NAMESPACE
): string {
  const root = meshConfig?.rootNamespace;
  return typeof root === 'string' && root ? root : fallback;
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
 * the control-plane namespace, so that root is compared too.
 *
 * The root shown comes from the picked ConfigMap, which skips `stopped` ones
 * and can be an `istio` one with no mesh config (so the fallback root), and it
 * is compared too.
 */
export function meshRootsAgree<T extends { metadata: { name: string }; jsonData?: any }>(
  configMaps: T[],
  fallback: string,
  stopped: string[] = [],
  running: string[] = []
): boolean {
  const roots = new Set<string>();
  for (const cm of configMaps) {
    const raw = cm.jsonData?.data?.mesh;
    if (!raw || !(cm.metadata.name === 'istio' || /^istio-[0-9a-z-]+$/.test(cm.metadata.name))) {
      continue;
    }
    const parsed = parseMeshConfig(raw);
    if (!parsed) return false;
    roots.add(meshRootNamespace(parsed, fallback));
  }
  // A running revision whose ConfigMap is missing or has no `mesh` key uses
  // the defaults, so its root is the control-plane namespace.
  for (const name of running) {
    const cm = configMaps.find(c => c.metadata.name === name);
    if (!cm?.jsonData?.data?.mesh) roots.add(fallback);
  }
  const picked = pickMeshConfigMap(configMaps, stopped);
  roots.add(meshRootNamespace(parseMeshConfig(picked?.jsonData?.data?.mesh), fallback));
  return roots.size <= 1;
}
