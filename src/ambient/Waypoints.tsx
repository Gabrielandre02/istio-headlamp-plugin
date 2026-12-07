import { K8s } from '@kinvolk/headlamp-plugin/lib';
import { Link, SectionBox } from '@kinvolk/headlamp-plugin/lib/CommonComponents';
import { getAllowedNamespaces } from '@kinvolk/headlamp-plugin/lib/k8s/cluster';
import { Alert, Box, Chip, Typography } from '@mui/material';
import { useMemo } from 'react';
import { ChipList } from '../components/common/SpecSection';
import { Mono, SpecTable } from '../components/detail/Table';
import { isIncomplete, ListState, listState } from '../lib/access';
import { hasRunningIstiod } from '../lib/controlPlaneParse';
import { useMeshStatus } from '../lib/detect';
import { USE_WAYPOINT, WAYPOINT_FOR } from '../lib/labels';
import { resolveWaypoint } from '../lib/mesh';
import { useMeshConfig } from '../lib/meshConfig';
import { namespacesScoped } from '../lib/overviewParse';
import { meshRoot } from '../lib/policyScope';
import {
  policiesForWaypoint,
  policyListReaches,
  RootContext,
  rootUnknownReason,
  WaypointPolicies,
  waypointRoot,
} from '../lib/waypointPolicies';
import { AuthorizationPolicy } from '../resources/security';
import { DataPlaneUnknownReasons, WaypointSection, waypointsEmptyText } from './Overview';

/**
 * One coverage cell: what was found, and whether the list behind it was
 * complete. A partial list keeps what it found and says more may exist.
 */
function Coverage({
  items,
  state,
  why = 'not readable',
  children,
}: {
  items: unknown[];
  state: ListState;
  /** Why an incomplete list is incomplete. */
  why?: string;
  /** Renders the items when there are any. */
  children: React.ReactNode;
}) {
  const incomplete = isIncomplete(state);
  if (items.length === 0) {
    return (
      <Typography component="span" variant="body2" color="text.disabled">
        {state === 'loading' ? 'loading…' : incomplete ? `unknown — ${why}` : 'none'}
      </Typography>
    );
  }
  return (
    <Box sx={{ display: 'flex', flexDirection: 'column', gap: 0.25 }}>
      {children}
      {incomplete && (
        <Typography variant="caption" color="text.secondary">
          may be incomplete — {why === 'not readable' ? 'some not readable' : why}
        </Typography>
      )}
    </Box>
  );
}

/**
 * The policies attached to a waypoint. Those on its GatewayClass whose namespace
 * may not be the mesh root are listed apart, so an unknown root neither hides
 * them nor counts them as attached.
 */
function PolicyCoverage({
  found,
  state,
  reaches,
  root,
}: {
  found: WaypointPolicies<AuthorizationPolicy>;
  state: ListState;
  /** False when cluster settings keep the list from reading every namespace it needs. */
  reaches: boolean;
  /** Why the root is not known, when it is not. */
  root: string;
}) {
  const { attached, unconfirmed } = found;
  // A list that answered in full is still short when the settings left out
  // the waypoint's namespace or the mesh root.
  const limited = !reaches && state === 'complete';
  if (attached.length === 0 && unconfirmed.length === 0 && state === 'complete' && !limited) {
    return <Chip size="small" label="none" variant="outlined" />;
  }
  const name = (p: AuthorizationPolicy) => `${p.metadata.namespace}/${p.metadata.name}`;
  return (
    <Coverage
      items={[...attached, ...unconfirmed]}
      state={limited ? 'partial' : state}
      why={
        limited
          ? "cluster settings may leave out the waypoint's namespace or the mesh root"
          : undefined
      }
    >
      {attached.map(({ policy, viaClass }) => (
        <Mono key={policy.metadata.uid}>
          {name(policy)} ({policy.action}
          {viaClass ? ', via GatewayClass' : ''})
        </Mono>
      ))}
      {unconfirmed.map(policy => (
        <Mono key={policy.metadata.uid}>
          {name(policy)} ({policy.action}, via GatewayClass, if {policy.metadata.namespace} is the
          mesh root)
        </Mono>
      ))}
      {unconfirmed.length > 0 && (
        <Typography variant="caption" color="text.secondary">
          A GatewayClass policy applies only from the mesh root namespace, which {root}.
        </Typography>
      )}
    </Coverage>
  );
}

interface Coverage {
  waypointKey: string;
  services: Array<{ name: string; namespace: string; source: string }>;
  namespaces: string[];
}

/**
 * Waypoints and what they actually cover.
 *
 * Enrolment is expressed by labels pointing *at* the waypoint, so the only way
 * to answer "what does this waypoint handle" is to scan Services and Namespaces
 * and resolve each one back. That reverse lookup is exactly what is tedious to
 * do with kubectl, so it belongs in the UI.
 */
export function WaypointsPage() {
  const status = useMeshStatus();
  const { waypoints, ambientEnabled, ztunnelUnknown, loading, gatewayListState } = status;
  const nsQuery = K8s.ResourceClasses.Namespace.useList();
  const svcQuery = K8s.ResourceClasses.Service.useList();
  const apQuery = AuthorizationPolicy.useList();
  const clusters = K8s.useSelectedClusters();
  const [namespaces] = nsQuery;
  const [services] = svcQuery;
  const [policies] = apQuery;
  // A refused list comes back empty; reading that as "nothing enrolled" or "no
  // policies" is a claim the data does not support. Nor is one cluster's
  // answer while another selected cluster has yet to answer.
  const states = {
    namespaces: listState(nsQuery, clusters),
    services: listState(svcQuery, clusters),
    policies: listState(apQuery, clusters),
  };
  // With allowed namespaces set, Headlamp lists only those, so a policy or an
  // istiod elsewhere is never read.
  const scoped = namespacesScoped(nsQuery, clusters, getAllowedNamespaces);
  // A GatewayClass policy attaches only from the mesh root.
  const configRoot = meshRoot(useMeshConfig());
  const rootContext: RootContext = {
    clusters: clusters.length,
    discoveryLimited: scoped && !hasRunningIstiod(status.istiod),
  };
  const root = waypointRoot(configRoot, rootContext);
  const listed =
    states.namespaces === 'complete'
      ? (namespaces ?? []).map(n => ({ name: n.metadata.name, cluster: n.cluster }))
      : null;

  const coverage = useMemo(() => {
    const map = new Map<string, Coverage>();
    const key = (ns?: string, name?: string) => `${ns ?? ''}/${name ?? ''}`;

    const nsByName = new Map((namespaces ?? []).map(n => [n.metadata.name, n]));

    (namespaces ?? []).forEach(ns => {
      const binding = resolveWaypoint(ns as any, ns as any);
      if (!binding.name || binding.disabled) return;
      const k = key(binding.namespace ?? ns.metadata.name, binding.name);
      const entry = map.get(k) ?? { waypointKey: k, services: [], namespaces: [] };
      entry.namespaces.push(ns.metadata.name);
      map.set(k, entry);
    });

    (services ?? []).forEach(svc => {
      const ns = nsByName.get(svc.metadata.namespace ?? '') ?? null;
      const binding = resolveWaypoint(svc as any, ns as any);
      if (!binding.name || binding.disabled || binding.source !== 'object') return;
      const k = key(binding.namespace ?? svc.metadata.namespace, binding.name);
      const entry = map.get(k) ?? { waypointKey: k, services: [], namespaces: [] };
      entry.services.push({
        name: svc.metadata.name,
        namespace: svc.metadata.namespace ?? '',
        source: binding.source,
      });
      map.set(k, entry);
    });

    return map;
  }, [namespaces, services]);

  if (loading || ztunnelUnknown) {
    return (
      <SectionBox title="Waypoints">
        <Alert severity="info">
          {loading ? (
            'Checking whether ambient mode is installed…'
          ) : (
            <>
              Cannot determine whether ambient mode is installed:{' '}
              <DataPlaneUnknownReasons gap={status} />.
            </>
          )}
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
    const k = `${w.metadata.namespace}/${w.metadata.name}`;
    return {
      waypoint: w,
      coverage: coverage.get(k) ?? { waypointKey: k, services: [], namespaces: [] },
      policies: policiesForWaypoint(
        policies ?? [],
        {
          name: w.metadata.name,
          namespace: w.metadata.namespace,
          gatewayClassName: w.jsonData?.spec?.gatewayClassName,
          cluster: w.cluster,
        },
        root
      ),
      policiesReach: policyListReaches(
        { namespace: w.metadata.namespace, cluster: w.cluster },
        root,
        scoped ? { listed } : null
      ),
    };
  });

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
            <Mono>
              {orphaned
                .map(r => `${r.waypoint.metadata.namespace}/${r.waypoint.metadata.name}`)
                .join(', ')}
            </Mono>
            . Label a namespace or Service with <Mono>{USE_WAYPOINT}</Mono> to route through it.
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
                >
                  {r.waypoint.metadata.namespace}/{r.waypoint.metadata.name}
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
              render: r => (
                <PolicyCoverage
                  found={r.policies}
                  state={states.policies}
                  reaches={r.policiesReach}
                  root={rootUnknownReason(configRoot, rootContext)}
                />
              ),
            },
          ]}
        />
      </SectionBox>
    </Box>
  );
}
