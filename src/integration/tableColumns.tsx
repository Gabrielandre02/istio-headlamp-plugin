import { K8s } from '@kinvolk/headlamp-plugin/lib';
import { KubeObject } from '@kinvolk/headlamp-plugin/lib/k8s/cluster';
import { Typography } from '@mui/material';
import { MESH_STYLE, MeshBadge } from '../components/common/Badges';
import { useSidecarInjectors } from '../lib/injection';
import { MeshState } from '../lib/mesh';
import {
  MeshColumnData,
  podCellState,
  podStateFromPod,
  workloadCellState,
} from '../lib/meshColumn';
import { requestOf } from '../lib/readScope';
import { useCoveredList, useReadScope } from '../lib/useReadScope';

/**
 * Adds a "Mesh" column to Headlamp's own Pod and workload lists.
 *
 * Only tables that declare an ID can be targeted, which today means
 * `headlamp-pods` and `headlamp-workloads`. Namespace and Service lists do not
 * set one, so those views get the information through their details sections
 * instead.
 */

/**
 * The data the cells last rendered with. Headlamp sorts and searches by
 * `getValue`, which cannot call hooks, so it works out the same badge from
 * this. The lists are cluster-wide, so any one cell's data serves every row.
 */
const latest: { pods?: MeshColumnData; workloads?: MeshColumnData } = {};

function usePodColumnData(): MeshColumnData {
  // react-query dedupes this across every cell in the table.
  const [namespaces] = useCoveredList(K8s.ResourceClasses.Namespace).query;
  const injectors = useSidecarInjectors();
  return (latest.pods = { namespaces, injectors });
}

function useWorkloadColumnData(): MeshColumnData {
  const [namespaces] = useCoveredList(K8s.ResourceClasses.Namespace).query;
  // Headlamp's workload page lists every pod for its charts, so this reads
  // the same cached list instead of asking again for each row.
  const { query } = useCoveredList(K8s.ResourceClasses.Pod);
  const { clusters, limitFor } = useReadScope();
  const injectors = useSidecarInjectors();
  return (latest.workloads = {
    namespaces,
    injectors,
    pods: { query, request: requestOf(K8s.ResourceClasses.Pod, []), clusters, limitFor },
  });
}

function PodMeshCell({ pod }: { pod: KubeObject }) {
  return <MeshBadge state={podCellState(pod, usePodColumnData())} />;
}

function WorkloadMeshCell({ workload }: { workload: KubeObject }) {
  const state = workloadCellState(workload, useWorkloadColumnData());
  return state ? (
    <MeshBadge state={state} />
  ) : (
    <Typography variant="body2" color="text.disabled">
      —
    </Typography>
  );
}

/** The badge text, so sorting and search match what the cell shows. */
const label = (state: MeshState | null) => (state ? MESH_STYLE[state.mode].label : '—');

// Headlamp caches getValue per row until the list changes, which can be before the
// cells have their data; a sort function is called anew on every sort. Search
// still reads the cached value.
const meshColumn = (render: (item: any) => JSX.Element, getValue: (item: any) => string) => ({
  id: 'istio-mesh',
  label: 'Mesh',
  getValue,
  sort: (a: any, b: any) => getValue(a).localeCompare(getValue(b)),
  render,
  gridTemplate: 'min-content',
});

export const meshColumnsProcessor = {
  id: 'istio-headlamp-plugin-mesh-column',
  processor: ({ id, columns }: { id: string; columns: any[] }) => {
    if (columns.some((c: any) => c?.id === 'istio-mesh')) return columns;

    if (id === 'headlamp-pods') {
      return insertBeforeAge(
        columns,
        meshColumn(
          item => <PodMeshCell pod={item} />,
          item => label(latest.pods ? podCellState(item, latest.pods) : podStateFromPod(item))
        )
      );
    }
    if (id === 'headlamp-workloads') {
      return insertBeforeAge(
        columns,
        meshColumn(
          item => <WorkloadMeshCell workload={item} />,
          item => (latest.workloads ? label(workloadCellState(item, latest.workloads)) : '')
        )
      );
    }
    return columns;
  },
};

/** Keep "Age" last, where people expect it. */
function insertBeforeAge(columns: any[], column: any): any[] {
  const ageIndex = columns.findIndex((c: any) => c === 'age' || c?.id === 'age');
  if (ageIndex < 0) return [...columns, column];
  return [...columns.slice(0, ageIndex), column, ...columns.slice(ageIndex)];
}
