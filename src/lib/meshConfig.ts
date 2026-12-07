import { K8s } from '@kinvolk/headlamp-plugin/lib';
import { useMemo } from 'react';
import { IstiodWhere, useControlPlaneNamespace } from './controlPlane';
import {
  MeshDefaultConfig,
  meshRootNamespace,
  meshRootsAgree,
  parseMeshConfig,
  pickMeshConfigMap,
} from './meshConfigParse';
import { limitedOnlyBySettings } from './readScope';
import { useCoveredList } from './useReadScope';

export * from './meshConfigParse';

/**
 * The mesh-wide proxy defaults, read from the `istio` ConfigMap.
 *
 * Almost nobody writes ProxyConfig resources: proxy settings overwhelmingly
 * live in `meshConfig.defaultConfig` here, and a ProxyConfig only ever layers
 * an exception on top. A Proxy Configs page that shows the exceptions and not
 * the defaults is empty on most clusters while the real configuration sits one
 * API call away.
 */

export interface MeshConfigResult {
  /** `meshConfig.defaultConfig`, the part that configures proxies. */
  defaultConfig?: MeshDefaultConfig;
  /** The whole parsed mesh config, for anything not covered above. */
  meshConfig?: Record<string, unknown>;
  /** The mesh root namespace, where mesh-wide policies live. */
  rootNamespace: string;
  /** The control-plane namespace the ConfigMap is read from. */
  namespace: string;
  /** Name of the ConfigMap the values came from. */
  sourceName?: string;
  loading: boolean;
  /** Set when the ConfigMap could not be read, usually RBAC. */
  error: unknown;
  /**
   * The root namespace is known rather than guessed: the istiod lookup
   * answered (a 500 is no better than a 403), the control-plane
   * namespace's ConfigMaps were listed, and the mesh configs there (one per
   * revision) all parse and name the same root. Otherwise
   * `rootNamespace` is Istio's default, and a mesh config elsewhere would go
   * unseen.
   */
  rootVerified: boolean;
  /** How far `namespace`, and the mesh config read from it, is known (`istiodWhere`). */
  where: IstiodWhere;
  /** The mesh configs the running istiods in `namespace` read (`runningMeshConfigNames`). */
  runningMeshConfigs: string[];
  /** A running istiod in `namespace` merges in a shared mesh config (`sharesMeshConfig`). */
  sharesMeshConfig: boolean;
  /** A managed control plane serves the cluster and no istiod was found. */
  managed: boolean;
  /** Other namespaces a running istiod was found in. */
  elsewhere: string[];
  /** Only the cluster settings kept the mesh config ConfigMaps from being read. */
  configMapsBySettings: boolean;
}

/** With `cluster`, the mesh config of that cluster only. */
export function useMeshConfig(cluster?: string): MeshConfigResult {
  const {
    namespace,
    loading: namespaceLoading,
    where,
    sharesMeshConfig,
    managed,
    runningNamespaces,
    stoppedMeshConfigs,
    runningMeshConfigs,
  } = useControlPlaneNamespace(cluster);
  // Keyed by value, as the lists below.
  const elsewhereKey = runningNamespaces.filter(ns => ns !== namespace).join(',');
  // Keyed by value: the lists are rebuilt whenever the lookup refreshes.
  const stoppedKey = stoppedMeshConfigs.join(',');
  const runningKey = runningMeshConfigs.join(',');
  const { query: configMapQuery, list: configMapList } = useCoveredList(
    K8s.ResourceClasses.ConfigMap,
    { namespace, cluster }
  );
  const [configMaps, error] = configMapQuery;
  const configMapState = configMapList.state;
  const configMapsBySettings = limitedOnlyBySettings(configMapList);
  const rootVerified = !namespaceLoading && where === 'known' && configMapState === 'complete';

  return useMemo(() => {
    // Another selected cluster may not have answered yet though items arrived.
    if (namespaceLoading || configMapState === 'loading' || configMaps === null) {
      return {
        rootNamespace: meshRootNamespace(undefined),
        namespace,
        loading: namespaceLoading || configMapState === 'loading' || !error,
        error,
        rootVerified,
        where,
        runningMeshConfigs: runningKey ? runningKey.split(',') : [],
        sharesMeshConfig,
        managed,
        elsewhere: elsewhereKey ? elsewhereKey.split(',') : [],
        configMapsBySettings,
      };
    }

    const stopped = stoppedKey ? stoppedKey.split(',') : [];
    const running = runningKey ? runningKey.split(',') : [];
    const candidate = pickMeshConfigMap(configMaps as any[], stopped);
    const meshConfig = parseMeshConfig((candidate?.jsonData as any)?.data?.mesh);

    return {
      meshConfig,
      rootNamespace: meshRootNamespace(meshConfig),
      namespace,
      defaultConfig: meshConfig?.defaultConfig as MeshDefaultConfig | undefined,
      sourceName: candidate?.metadata.name,
      loading: false,
      error,
      // Per-revision mesh configs that disagree on the root leave it open.
      rootVerified:
        rootVerified && meshRootsAgree(configMaps as any[], stopped, running, sharesMeshConfig),
      where,
      runningMeshConfigs: running,
      sharesMeshConfig,
      managed,
      elsewhere: elsewhereKey ? elsewhereKey.split(',') : [],
      configMapsBySettings,
    };
  }, [
    namespace,
    namespaceLoading,
    where,
    sharesMeshConfig,
    managed,
    elsewhereKey,
    configMaps,
    error,
    rootVerified,
    configMapsBySettings,
    configMapState,
    stoppedKey,
    runningKey,
  ]);
}

export { isForbidden } from './access';
