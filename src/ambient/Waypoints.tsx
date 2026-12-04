import { K8s } from '@kinvolk/headlamp-plugin/lib';
import { Link, SectionBox, SectionHeader } from '@kinvolk/headlamp-plugin/lib/CommonComponents';
import { KubeObject } from '@kinvolk/headlamp-plugin/lib/k8s/cluster';
import { Alert, Box, Chip, Typography } from '@mui/material';
import { Fragment, useMemo } from 'react';
import { ChipList } from '../components/common/SpecSection';
import { Mono, SpecTable } from '../components/detail/Table';
import { clusterScope, isIncomplete, ListState, listState } from '../lib/access';
import { useMeshStatus } from '../lib/detect';
import { USE_WAYPOINT, WAYPOINT_FOR } from '../lib/labels';
import { policiesByWaypoint, waypointCoverage, waypointKey } from '../lib/mesh';
import { AuthorizationPolicy } from '../resources/security';
import { WaypointSection, waypointsEmptyText } from './Overview';

/**
 * One coverage cell: what was found, and whether the list behind it was
 * complete. A partial list keeps what it found and says more may exist.
 */
function Coverage({
  items,
  state,
  children,
}: {
  items: unknown[];
  state: ListState;
  /** Renders the items when there are any. */
  children: React.ReactNode;
}) {
  const incomplete = isIncomplete(state);
  if (items.length === 0) {
    return (
      <Typography component="span" variant="body2" color="text.disabled">
        {state === 'loading' ? 'loading…' : incomplete ? 'unknown — not readable' : 'none'}
      </Typography>
    );
  }
  return (
    <Box sx={{ display: 'flex', flexDirection: 'column', gap: 0.25 }}>
      {children}
      {incomplete && (
        <Typography variant="caption" color="text.secondary">
          may be incomplete — some not readable
        </Typography>
      )}
    </Box>
  );
}

/**
 * Waypoints and what they actually cover.
 *
 * Enrolment is expressed by labels pointing *at* the waypoint, so the only way
 * to answer "what does this waypoint handle" is to scan Services and Namespaces
 * and resolve each one back. That reverse lookup is exactly what is tedious to
 * do with kubectl, so it belongs in the UI.
 *
 * Each selected cluster runs its own mesh, so each gets its own page: its own
 * control plane, and list states that another cluster's 403 cannot change.
 */
export function WaypointsPage() {
  const clusters = K8s.useSelectedClusters();
  if (clusters.length <= 1) return <ClusterWaypoints />;
  return (
    <>
      {clusters.map(cluster => (
        <Fragment key={cluster}>
          <SectionHeader title={cluster} />
          <ClusterWaypoints cluster={cluster} />
        </Fragment>
      ))}
    </>
  );
}

function ClusterWaypoints({ cluster }: { cluster?: string }) {
  const {
    waypoints,
    ambientEnabled,
    ztunnelUnknown,
    dataPlaneForbiddenNamespaces,
    loading,
    gatewayListState,
  } = useMeshStatus(cluster);
  const scope = clusterScope(cluster);
  const nsQuery = K8s.ResourceClasses.Namespace.useList(scope);
  const svcQuery = K8s.ResourceClasses.Service.useList(scope);
  const apQuery = AuthorizationPolicy.useList(scope);
  const [namespaces] = nsQuery;
  const [services] = svcQuery;
  const [policies] = apQuery;
  // A refused list comes back empty; reading that as "nothing enrolled" or "no
  // policies" is a claim the data does not support.
  const states = {
    namespaces: listState(nsQuery),
    services: listState(svcQuery),
    policies: listState(apQuery),
  };

  const coverage = useMemo(() => waypointCoverage(namespaces, services), [namespaces, services]);
  const policiesFor = useMemo(() => policiesByWaypoint(policies), [policies]);

  if (loading || ztunnelUnknown) {
    return (
      <SectionBox title="Waypoints">
        <Alert severity="info">
          {loading
            ? 'Checking whether ambient mode is installed…'
            : `Cannot determine whether ambient mode is installed. DaemonSet access was denied in ${
                dataPlaneForbiddenNamespaces.join(', ') || 'one or more namespaces'
              }.`}
        </Alert>
      </SectionBox>
    );
  }

  if (!ambientEnabled) {
    return (
      <SectionBox title="Waypoints">
        <Alert severity="info">
          This mesh does not run ambient mode (no <Mono>ztunnel</Mono> DaemonSet), so there are no
          waypoints. Sidecar proxies handle L7 for injected workloads.
        </Alert>
      </SectionBox>
    );
  }

  const rows = waypoints.map(w => {
    const k = waypointKey(w.cluster, w.metadata.namespace, w.metadata.name);
    return {
      waypoint: w,
      coverage: coverage.get(k) ?? { services: [], namespaces: [] },
      policies: policiesFor.get(k) ?? [],
    };
  });

  const label = (w: KubeObject) => `${w.metadata.namespace}/${w.metadata.name}`;

  // Only a waypoint whose enrolments could all be read can be called orphaned.
  const orphaned =
    states.namespaces !== 'complete' || states.services !== 'complete'
      ? []
      : rows.filter(r => r.coverage.services.length === 0 && r.coverage.namespaces.length === 0);

  return (
    <Box sx={{ pt: 3, pb: 6 }}>
      {/*
        No page-level heading here: the first section is already titled
        "Waypoints (n)", and having both read as a duplicated heading.
      */}
      {orphaned.length > 0 && (
        <Box sx={{ px: 2 }}>
          <Alert severity="warning">
            {orphaned.length} waypoint{orphaned.length === 1 ? ' is' : 's are'} deployed but nothing
            is enrolled with {orphaned.length === 1 ? 'it' : 'them'}:{' '}
            <Mono>{orphaned.map(r => label(r.waypoint)).join(', ')}</Mono>. Label a namespace or
            Service with <Mono>{USE_WAYPOINT}</Mono> to route through it.
          </Alert>
        </Box>
      )}

      <WaypointSection waypoints={waypoints} state={gatewayListState} />

      <SectionBox title="Coverage">
        <Typography variant="body2" color="text.secondary" sx={{ mb: 1 }}>
          Resolved from <Mono>{USE_WAYPOINT}</Mono> labels on namespaces and Services.
        </Typography>
        <SpecTable
          items={rows}
          emptyText={waypointsEmptyText(gatewayListState)}
          columns={[
            {
              label: 'Waypoint',
              render: r => (
                <Link
                  routeName="gateway"
                  params={{
                    name: r.waypoint.metadata.name,
                    namespace: r.waypoint.metadata.namespace,
                  }}
                  activeCluster={r.waypoint.cluster}
                >
                  {label(r.waypoint)}
                </Link>
              ),
            },
            {
              label: 'Handles',
              render: r => <Mono>{r.waypoint.metadata.labels?.[WAYPOINT_FOR] ?? 'service'}</Mono>,
            },
            {
              label: 'Namespaces enrolled',
              render: r => (
                <Coverage items={r.coverage.namespaces} state={states.namespaces}>
                  <ChipList items={r.coverage.namespaces} />
                </Coverage>
              ),
            },
            {
              label: 'Services explicitly enrolled',
              render: r => (
                <Coverage items={r.coverage.services} state={states.services}>
                  <ChipList items={r.coverage.services.map(s => `${s.namespace}/${s.name}`)} />
                </Coverage>
              ),
            },
            {
              label: 'L7 policies attached',
              render: r =>
                r.policies.length === 0 && states.policies === 'complete' ? (
                  <Chip size="small" label="none" variant="outlined" />
                ) : (
                  <Coverage items={r.policies} state={states.policies}>
                    {r.policies.map(p => (
                      <Mono key={p.metadata.uid}>
                        {p.metadata.namespace}/{p.metadata.name} ({p.action})
                      </Mono>
                    ))}
                  </Coverage>
                ),
            },
          ]}
        />
      </SectionBox>
    </Box>
  );
}
