import { K8s } from '@kinvolk/headlamp-plugin/lib';
import { SectionBox, SectionHeader } from '@kinvolk/headlamp-plugin/lib/CommonComponents';
import { Alert, Box, Typography } from '@mui/material';
import { Fragment } from 'react';
import type { IstiodWhere } from '../../lib/controlPlaneParse';
import { isForbidden, useMeshConfig } from '../../lib/meshConfig';
import { meshDefaultMissingText, meshDefaultScopeText } from '../../lib/meshConfigParse';
import { ProxyConfig } from '../../resources/networking';
import { GenericList } from '../common/GenericList';
import { InlineSpec } from '../common/InlineSpec';
import { ChipList, Row, SpecSection } from '../common/SpecSection';
import { SpecTree } from '../common/SpecTree';
import { Mono } from './Table';

/**
 * Proxy configuration, mesh default first and per-workload overrides second.
 *
 * ProxyConfig resources are rare; the settings that actually apply to every
 * proxy live in `meshConfig.defaultConfig` in the `istio` ConfigMap. Listing
 * only the resources left this page blank on clusters that are configured
 * perfectly well, and said nothing about what the proxies are actually running
 * with.
 */
export function ProxyConfigsPage() {
  const clusters = K8s.useSelectedClusters();
  const multi = clusters.length > 1;
  return (
    <Box sx={{ pb: 6 }}>
      <SectionHeader title="Proxy configuration" />

      {/* Each cluster's istiod reads its own mesh config. */}
      {(multi ? clusters : [undefined]).map(cluster => (
        <Fragment key={cluster ?? ''}>
          {multi && <SectionHeader title={cluster} />}
          <ClusterMeshDefault cluster={cluster} />
        </Fragment>
      ))}

      <ProxyConfigOverrides />
    </Box>
  );
}

function ClusterMeshDefault({ cluster }: { cluster?: string }) {
  const {
    defaultConfig,
    sourceName,
    namespace,
    configLoading,
    error,
    configMapsBySettings,
    where,
    runningMeshConfigs,
    sharesMeshConfig,
    managed,
    elsewhere,
  } = useMeshConfig(cluster);

  return (
    <MeshDefaultSection
      defaultConfig={defaultConfig}
      sourceName={sourceName}
      namespace={namespace}
      loading={configLoading}
      error={error}
      bySettings={configMapsBySettings}
      where={where}
      runningMeshConfigs={runningMeshConfigs}
      sharesMeshConfig={sharesMeshConfig}
      managed={managed}
      elsewhere={elsewhere}
    />
  );
}

function MeshDefaultSection({
  defaultConfig,
  sourceName,
  namespace,
  loading,
  error,
  bySettings,
  where,
  runningMeshConfigs,
  sharesMeshConfig,
  managed,
  elsewhere,
}: {
  defaultConfig?: Record<string, unknown>;
  sourceName?: string;
  namespace: string;
  loading: boolean;
  error: unknown;
  /** Only the cluster settings kept the ConfigMaps in `namespace` from being read. */
  bySettings: boolean;
  /** How far `namespace`, and the ConfigMap read from it, is known (`istiodWhere`). */
  where: IstiodWhere;
  /** The mesh configs the running istiods read (`runningMeshConfigNames`). */
  runningMeshConfigs: string[];
  /** A running istiod merges in a shared mesh config (`sharesMeshConfig`). */
  sharesMeshConfig: boolean;
  /** A managed control plane serves the cluster and no istiod was found. */
  managed: boolean;
  /** Other namespaces a running istiod was found in. */
  elsewhere: string[];
}) {
  if (loading) return null;

  if (error) {
    return (
      <SectionBox title="Mesh default">
        <Alert severity={isForbidden(error) ? 'info' : 'warning'}>
          {isForbidden(error)
            ? `You do not have permission to read ConfigMaps in ${namespace}, so the mesh-wide proxy defaults cannot be shown.`
            : 'The istio ConfigMap could not be read, so the mesh-wide proxy defaults cannot be shown.'}
        </Alert>
      </SectionBox>
    );
  }

  if (!defaultConfig || Object.keys(defaultConfig).length === 0) {
    return (
      <SectionBox title="Mesh default">
        <Typography variant="body2" color="text.secondary">
          {meshDefaultMissingText({
            sourceName,
            namespace,
            bySettings,
            where,
            runningMeshConfigs,
            sharesMeshConfig,
            managed,
            elsewhere,
          })}
        </Typography>
      </SectionBox>
    );
  }

  const rows: Row[] = [
    { name: 'Concurrency', value: valueOf(defaultConfig.concurrency) },
    { name: 'Discovery address', value: valueOf(defaultConfig.discoveryAddress) },
    {
      name: 'Hold application until proxy starts',
      value: valueOf(defaultConfig.holdApplicationUntilProxyStarts),
    },
    { name: 'Termination drain duration', value: valueOf(defaultConfig.terminationDrainDuration) },
    { name: 'Proxy metadata', value: metadataChips(defaultConfig.proxyMetadata) },
    {
      name: 'Image',
      value: defaultConfig.image ? (
        <InlineSpec value={defaultConfig.image} path={['image']} />
      ) : undefined,
    },
  ];

  // Whatever the rows above do not cover. On most clusters this is empty, and
  // rendering the whole of defaultConfig underneath them just repeated it.
  const remaining = Object.fromEntries(
    Object.entries(defaultConfig).filter(([key]) => !SUMMARISED_KEYS.has(key))
  );

  return (
    <SpecSection title="Mesh default" rows={rows}>
      <Typography variant="body2" color="text.secondary" sx={{ mt: 2 }}>
        From <Mono>{`${namespace}/${sourceName}`}</Mono>, key <Mono>mesh</Mono> →{' '}
        <Mono>defaultConfig</Mono>.{' '}
        {meshDefaultScopeText({
          sourceName: sourceName ?? '',
          namespace,
          where,
          runningMeshConfigs,
          sharesMeshConfig,
          managed,
          elsewhere,
        })}
      </Typography>
      {Object.keys(remaining).length > 0 && (
        <Box sx={{ mt: 2 }}>
          <Typography variant="subtitle2" sx={{ mb: 1 }}>
            Other settings
          </Typography>
          <SpecTree value={remaining} path={[]} collapseDepth={1} />
        </Box>
      )}
    </SpecSection>
  );
}

/** Fields the summary rows already show, so the tree below does not repeat them. */
const SUMMARISED_KEYS = new Set([
  'concurrency',
  'discoveryAddress',
  'holdApplicationUntilProxyStarts',
  'terminationDrainDuration',
  'proxyMetadata',
  'image',
]);

/** The ProxyConfig resources themselves, which layer on top of the mesh default. */
function ProxyConfigOverrides() {
  return (
    <Box>
      <GenericList
        id={ProxyConfig.listRoute}
        title="Overrides (ProxyConfig)"
        resourceClass={ProxyConfig}
        columns={[
          {
            id: 'concurrency',
            label: 'Concurrency',
            getValue: (p: ProxyConfig) => p.spec.concurrency ?? '',
          },
          {
            id: 'selector',
            label: 'Applies to',
            getValue: (p: ProxyConfig) => JSON.stringify(p.spec.selector?.matchLabels ?? {}),
            render: (p: ProxyConfig) => {
              const labels = p.spec.selector?.matchLabels;
              return labels && Object.keys(labels).length > 0 ? (
                <ChipList items={Object.entries(labels).map(([k, v]) => `${k}=${v}`)} />
              ) : (
                <Typography variant="body2" color="text.secondary">
                  all of {p.metadata.namespace}
                </Typography>
              );
            },
          },
        ]}
        description="ProxyConfig resources override the mesh default for a namespace or for the workloads they select. Most meshes have none, and that is normal."
      />
    </Box>
  );
}

function valueOf(value: unknown) {
  if (value === undefined || value === null) return undefined;
  return <Mono>{String(value)}</Mono>;
}

function metadataChips(metadata: unknown) {
  if (!metadata || typeof metadata !== 'object') return undefined;
  const entries = Object.entries(metadata as Record<string, string>);
  if (entries.length === 0) return undefined;
  return <ChipList items={entries.map(([k, v]) => `${k}=${v}`)} />;
}
