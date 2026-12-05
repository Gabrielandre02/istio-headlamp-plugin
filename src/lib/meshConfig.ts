import { K8s } from '@kinvolk/headlamp-plugin/lib';
import { useMemo } from 'react';
import { listState } from './access';
import { useControlPlaneNamespace } from './controlPlane';
import {
  MeshDefaultConfig,
  meshRootNamespace,
  meshRootsAgree,
  parseMeshConfig,
  pickMeshConfigMap,
} from './meshConfigParse';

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
   * `rootNamespace` is the control-plane namespace by default, and a mesh
   * config elsewhere would go unseen.
   */
  rootVerified: boolean;
  /** The namespace istiod runs in was found, not the `istio-system` fallback. */
  namespaceKnown: boolean;
}

export function useMeshConfig(): MeshConfigResult {
  const {
    namespace,
    loading: namespaceLoading,
    known: namespaceKnown,
    stoppedMeshConfigs,
    runningMeshConfigs,
  } = useControlPlaneNamespace();
  // Keyed by value: the lists are rebuilt whenever the lookup refreshes.
  const stoppedKey = stoppedMeshConfigs.join(',');
  const runningKey = runningMeshConfigs.join(',');
  const configMapQuery = K8s.ResourceClasses.ConfigMap.useList({ namespace });
  const [configMaps, error] = configMapQuery;
  const configMapState = listState(configMapQuery);
  const rootVerified = !namespaceLoading && namespaceKnown && configMapState === 'complete';

  return useMemo(() => {
    if (namespaceLoading || configMaps === null) {
      return {
        rootNamespace: meshRootNamespace(undefined, namespace),
        namespace,
        loading: namespaceLoading || !error,
        error,
        rootVerified,
        namespaceKnown,
      };
    }

    const stopped = stoppedKey ? stoppedKey.split(',') : [];
    const running = runningKey ? runningKey.split(',') : [];
    const candidate = pickMeshConfigMap(configMaps as any[], stopped);
    const meshConfig = parseMeshConfig((candidate?.jsonData as any)?.data?.mesh);

    return {
      meshConfig,
      rootNamespace: meshRootNamespace(meshConfig, namespace),
      namespace,
      defaultConfig: meshConfig?.defaultConfig as MeshDefaultConfig | undefined,
      sourceName: candidate?.metadata.name,
      loading: false,
      error,
      // Per-revision mesh configs that disagree on the root leave it open.
      rootVerified:
        rootVerified && meshRootsAgree(configMaps as any[], namespace, stopped, running),
      namespaceKnown,
    };
  }, [
    namespace,
    namespaceLoading,
    namespaceKnown,
    configMaps,
    error,
    rootVerified,
    stoppedKey,
    runningKey,
  ]);
}

export { isForbidden } from './access';
