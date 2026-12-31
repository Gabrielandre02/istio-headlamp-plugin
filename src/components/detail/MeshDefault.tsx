import { useMeshConfig } from '../../lib/meshConfig';
import { Mono } from './Table';

/**
 * A field the resource leaves unset, which Istio takes from the mesh config of
 * the resource's cluster. Says so when that mesh config cannot be read.
 */
export function MeshDefault({
  cluster,
  valueOf,
}: {
  cluster?: string;
  valueOf: (mesh: Record<string, unknown>) => string;
}) {
  const { meshConfig, configLoading, error } = useMeshConfig(cluster);
  if (configLoading) return <Mono>mesh default</Mono>;
  if (error || !meshConfig) return <Mono>mesh default (not read)</Mono>;
  return <Mono>{`${valueOf(meshConfig)} (mesh default)`}</Mono>;
}
