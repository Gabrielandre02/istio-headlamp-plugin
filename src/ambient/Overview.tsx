import { Icon } from '@iconify/react';
import { K8s } from '@kinvolk/headlamp-plugin/lib';
import { Link, SectionBox, SectionHeader } from '@kinvolk/headlamp-plugin/lib/CommonComponents';
import { Alert, Box, Card, CardContent, Chip, Typography } from '@mui/material';
import { Fragment, ReactNode, useMemo } from 'react';
import { MeshBadge } from '../components/common/Badges';
import { ChipList } from '../components/common/SpecSection';
import { Mono, SpecTable } from '../components/detail/Table';
import { ListState } from '../lib/access';
import {
  DataPlaneGap,
  dataPlaneUnknownDetail,
  dataPlaneUnknownReasons,
  istiodDeploymentSummary,
  istiodVersion,
  managedStatusNote,
} from '../lib/controlPlaneParse';
import { useIstioCrds, useMeshStatus } from '../lib/detect';
import { useSidecarInjectors } from '../lib/injection';
import { WAYPOINT_CONTROLLER } from '../lib/labels';
import { namespaceMeshState, resolveWaypoint } from '../lib/mesh';
import {
  Coverage,
  crdEmptyText,
  crdNote,
  dataPlaneMode,
  dataPlaneModeUnconfirmed,
  describeEnrolment,
  enrolmentEmptyText,
  enrolmentNote,
  istiodCountText,
  showEnrolmentCounts,
  undecidedWaypointsNote,
  waypointListState,
  waypointsEmptyText,
  waypointsNote,
  waypointsTitle,
} from '../lib/overviewParse';
import { useCoveredList } from '../lib/useReadScope';
import { useWaypoints } from '../lib/useWaypoints';
import { ClassesFor, gatewayLabel, waypointHandlesText } from '../lib/waypointClass';

/**
 * Mesh Overview: the page that answers "what kind of mesh is this, and is it healthy"
 * before you go looking at individual resources.
 *
 * Each selected cluster runs its own mesh, with its own control-plane
 * namespace, so each gets its own overview.
 */
export function MeshOverview() {
  const clusters = K8s.useSelectedClusters();
  const multi = clusters.length > 1;
  return (
    <>
      <SectionHeader title="Istio mesh overview" />
      {(multi ? clusters : [undefined]).map(cluster => (
        <Fragment key={cluster ?? ''}>
          {multi && <SectionHeader title={cluster} />}
          <ClusterOverview cluster={cluster} />
        </Fragment>
      ))}
    </>
  );
}

function ClusterOverview({ cluster }: { cluster?: string }) {
  const status = useMeshStatus(cluster);
  const waypoints = useWaypoints(status.gateways);
  const { crds, state: crdState, pending: crdPending } = useIstioCrds(cluster);
  const crdCoverage: Coverage = { state: crdState, pending: crdPending };
  const { query: nsQuery, list: nsList } = useCoveredList(K8s.ResourceClasses.Namespace, {
    cluster,
  });
  const [namespaces] = nsQuery;
  // A refused or pending list comes back empty; only an answered one says
  // that no namespace is enrolled or that no Istio CRD is installed.
  // With allowed namespaces set, Headlamp lists only those, so a list that
  // answered in full is still not every namespace: the counts say so.
  const nsCoverage: Coverage = {
    state: nsList.fetched,
    pending: nsList.pending,
    scoped: nsList.limited,
    missing: nsList.missingNamespaces,
  };
  const injectors = useSidecarInjectors(cluster, { podReasons: true });

  const enrolment = useMemo(() => {
    const rows = (namespaces ?? []).map(ns => ({
      ns,
      state: namespaceMeshState(ns, injectors),
      waypoint: resolveWaypoint(ns as any, ns as any),
    }));
    return {
      rows: rows.filter(r => r.state.mode !== 'out-of-mesh'),
      ambient: rows.filter(r => r.state.mode === 'ambient').length,
      sidecar: rows.filter(r => r.state.mode === 'sidecar').length,
      out: rows.filter(r => r.state.mode === 'out-of-mesh').length,
    };
  }, [namespaces, injectors]);

  if (
    !status.controlPlaneLoading &&
    !status.controlPlaneUnknown &&
    status.istiod.length === 0 &&
    status.managed.length === 0
  ) {
    return (
      <SectionBox title="Istio">
        <Alert severity="warning">
          {status.istiodWhere === 'none' ? (
            <>
              No <Mono>istiod</Mono> Deployment was found in any namespace. Either Istio is not
              installed, or its control plane runs elsewhere (a remote or external control plane).
            </>
          ) : (
            <>
              No <Mono>istiod</Mono> Deployment found in <Mono>{status.namespace}</Mono>. Either
              Istio is not installed, it lives in another namespace, or this account cannot read
              that namespace.
            </>
          )}
        </Alert>
      </SectionBox>
    );
  }

  const version = istiodVersion(status.istiod);
  const istiods = istiodDeploymentSummary(status.istiod);
  const managedOnly = status.istiod.length === 0 && status.managed.length > 0;
  const managedNote = managedStatusNote(status.managed);

  return (
    // Headlamp's own pages get their breathing room from the layout; a plugin
    // route renders bare, so the last section sat flush against the bottom edge.
    <Box sx={{ pb: 6 }}>
      <Box
        sx={{
          display: 'grid',
          gap: 2,
          gridTemplateColumns: { xs: '1fr', sm: '1fr 1fr', lg: 'repeat(4, 1fr)' },
          px: 2,
        }}
      >
        <StatCard
          icon="mdi:cog-outline"
          label="Control plane"
          value={
            status.controlPlaneLoading
              ? 'Loading…'
              : status.controlPlaneUnknown
              ? 'Cannot determine'
              : managedOnly
              ? 'Managed'
              : version ?? (status.istiod.length > 0 ? 'Version unknown' : 'Not found')
          }
          detail={
            status.controlPlaneLoading
              ? 'Checking the control plane'
              : status.controlPlaneUnknown
              ? status.istiodHidden
                ? 'No running istiod among the namespaces listed'
                : status.managedUnknown
                ? 'ControlPlaneRevision access denied in istio-system'
                : status.controlPlaneDenied
                ? `Deployment access denied in ${
                    status.controlPlaneForbiddenNamespaces.join(', ') || 'the cluster'
                  }`
                : 'Deployment listing failed'
              : managedOnly
              ? `Google-managed: ${status.managed.map(m => m.name).join(', ')}${managedNote}`
              : istiodCountText(
                  istiods.text,
                  status.namespace,
                  status.istiodListLimited,
                  status.istiodElsewhere
                )
          }
          tone={
            status.controlPlaneLoading
              ? 'warn'
              : status.controlPlaneUnknown
              ? 'warn'
              : managedOnly
              ? managedNote
                ? 'warn'
                : 'ok'
              : istiods.stopped
              ? 'warn'
              : status.istiod.length > 0
              ? 'ok'
              : 'bad'
          }
        />
        <StatCard
          icon="mdi:waves"
          label="Data plane mode"
          value={
            status.dataPlaneLoading
              ? 'Loading…'
              : status.ztunnelUnknown
              ? 'Cannot determine'
              : dataPlaneMode(status.ambientEnabled, enrolment, nsCoverage)
          }
          detail={
            status.dataPlaneLoading
              ? 'Checking DaemonSets'
              : status.ztunnelUnknown
              ? dataPlaneUnknownDetail(status)
              : describeEnrolment(enrolment, nsCoverage)
          }
          tone={
            status.dataPlaneLoading ||
            status.ztunnelUnknown ||
            dataPlaneModeUnconfirmed(status.ambientEnabled, enrolment, nsCoverage)
              ? 'warn'
              : 'ok'
          }
        />
        <DaemonSetCard
          icon="mdi:tunnel-outline"
          label="ztunnel"
          ds={status.ztunnel}
          missingNote="not installed (sidecar mesh)"
          unknown={status.ztunnelUnknown}
          loading={status.dataPlaneLoading}
          unknownDetail={dataPlaneUnknownDetail(status)}
        />
        <DaemonSetCard
          icon="mdi:lan-connect"
          label="istio-cni"
          ds={status.cni}
          missingNote="not installed"
          unknown={status.cniUnknown}
          loading={status.dataPlaneLoading}
          unknownDetail={dataPlaneUnknownDetail(status)}
        />
      </Box>

      {(status.ztunnelUnknown || status.cniUnknown) && (
        <Box sx={{ px: 2, pt: 2 }}>
          <Alert severity="info">
            {status.ztunnelUnknown
              ? 'Ambient mode could not be confirmed'
              : 'Ambient mode was confirmed by ztunnel, but istio-cni could not be confirmed'}
            : <DataPlaneUnknownReasons gap={status} />.
          </Alert>
        </Box>
      )}

      {status.ambientEnabled && !status.cni && !status.cniUnknown && !status.dataPlaneLoading && (
        <Box sx={{ px: 2, pt: 2 }}>
          <Alert severity="error">
            ztunnel is running but the <Mono>istio-cni</Mono> DaemonSet is missing. Ambient mode
            cannot redirect traffic without it.
          </Alert>
        </Box>
      )}

      <SectionBox title="Namespace enrolment">
        {showEnrolmentCounts(nsCoverage) && (
          <Box sx={{ display: 'flex', gap: 1, mb: 2, flexWrap: 'wrap' }}>
            <Chip
              icon={<Icon icon="mdi:waves" width={16} />}
              color="success"
              label={`${enrolment.ambient} ambient`}
            />
            <Chip
              icon={<Icon icon="mdi:car-side" width={16} />}
              color="info"
              label={`${enrolment.sidecar} sidecar`}
            />
            <Chip variant="outlined" label={`${enrolment.out} out of mesh`} />
          </Box>
        )}
        <InventoryNote text={enrolmentNote(nsCoverage, enrolment.rows.length)} />
        <SpecTable
          items={enrolment.rows}
          emptyText={enrolmentEmptyText(nsCoverage)}
          columns={[
            {
              label: 'Namespace',
              render: r => (
                <Link
                  routeName="namespace"
                  params={{ name: r.ns.metadata.name }}
                  activeCluster={r.ns.cluster}
                >
                  {r.ns.metadata.name}
                </Link>
              ),
            },
            { label: 'Mode', render: r => <MeshBadge state={r.state} /> },
            { label: 'Revision', render: r => <Mono>{r.state.revision}</Mono> },
            {
              label: 'Default waypoint',
              render: r =>
                r.waypoint.disabled ? (
                  <Chip size="small" label="disabled" variant="outlined" />
                ) : (
                  <Mono>{r.waypoint.name}</Mono>
                ),
            },
            {
              label: 'Why',
              render: r => (
                <Typography variant="body2" color="text.secondary">
                  {r.state.reason}
                </Typography>
              ),
            },
          ]}
        />
      </SectionBox>

      <WaypointSection
        waypoints={waypoints.waypoints}
        undecided={waypoints.undecided}
        classesFor={waypoints.classesFor}
        classesLoadingFor={waypoints.loadingFor}
        classesLoading={waypoints.loading}
        state={status.gatewayListState}
        bySettings={status.gatewayListBySettings}
      />

      <SectionBox title="Installed Istio APIs">
        <Typography variant="body2" color="text.secondary" sx={{ mb: 1 }}>
          The sidebar lists every kind; a kind whose CRD is missing says so on its list page.
        </Typography>
        <InventoryNote text={crdNote(crdCoverage, crds.size)} />
        <SpecTable
          items={[...crds.values()].sort((a, b) => a.key.localeCompare(b.key))}
          emptyText={crdEmptyText(crdCoverage)}
          columns={[
            { label: 'Kind', render: c => <Mono>{c.kind}</Mono> },
            { label: 'Group', render: c => <Mono>{c.group}</Mono> },
            { label: 'Served versions', render: c => <ChipList items={c.servedVersions} /> },
          ]}
        />
      </SectionBox>
    </Box>
  );
}

export function WaypointSection({
  waypoints,
  undecided,
  classesFor,
  classesLoadingFor,
  classesLoading,
  state,
  bySettings = false,
}: {
  waypoints: any[];
  /** Gateways that may be waypoints, as their GatewayClasses were not read. */
  undecided: any[];
  /** The GatewayClasses read for a Gateway's cluster; null where they were not. */
  classesFor: ClassesFor;
  /** A Gateway's own cluster has yet to return its GatewayClasses. */
  classesLoadingFor: (gateway: any) => boolean;
  /** Some cluster has yet to return its GatewayClasses. */
  classesLoading: boolean;
  /** How far the Gateway list can be trusted. */
  state: ListState;
  /** Only the cluster settings cut the Gateway list short. */
  bySettings?: boolean;
}) {
  const listState = waypointListState(state, classesLoading);
  const multiCluster = new Set([...waypoints, ...undecided].map(g => g.cluster)).size > 1;
  const notes = [
    waypointsNote(waypoints.length, state, bySettings, classesLoading),
    undecidedWaypointsNote(undecided.map(g => gatewayLabel(g, multiCluster))),
  ].filter(Boolean);
  return (
    <SectionBox title={waypointsTitle(waypoints.length, listState, bySettings, undecided.length)}>
      <Typography variant="body2" color="text.secondary" sx={{ mb: 1 }}>
        Waypoints are Gateways whose GatewayClass uses the <Mono>{WAYPOINT_CONTROLLER}</Mono>{' '}
        controller, such as <Mono>istio-waypoint</Mono>. They provide the L7 features that ztunnel
        does not: HTTP-level authorization, routing and telemetry.
      </Typography>
      {notes.map(note => (
        <Typography key={note} variant="body2" color="text.secondary" sx={{ mb: 1 }}>
          {note}
        </Typography>
      ))}
      <SpecTable
        items={waypoints}
        emptyText={waypointsEmptyText(listState, bySettings, undecided.length)}
        columns={[
          {
            label: 'Name',
            render: w => (
              <Link
                routeName="gateway"
                params={{ name: w.metadata.name, namespace: w.metadata.namespace }}
                activeCluster={w.cluster}
              >
                {w.metadata.name}
              </Link>
            ),
          },
          {
            label: 'Namespace',
            render: w => (
              <Link
                routeName="namespace"
                params={{ name: w.metadata.namespace }}
                activeCluster={w.cluster}
              >
                {w.metadata.namespace}
              </Link>
            ),
          },
          {
            label: 'Handles',
            render: w => <Mono>{waypointHandlesText(w, classesFor(w), classesLoadingFor(w))}</Mono>,
          },
          {
            label: 'Programmed',
            render: w => {
              const cond = (w.jsonData?.status?.conditions ?? []).find(
                (c: any) => c.type === 'Programmed'
              );
              return (
                <Chip
                  size="small"
                  color={cond?.status === 'True' ? 'success' : 'error'}
                  label={cond?.status === 'True' ? 'Ready' : cond?.reason ?? 'Unknown'}
                  variant="outlined"
                />
              );
            },
          },
          {
            label: 'Address',
            render: w => (
              <Mono>
                {(w.jsonData?.status?.addresses ?? []).map((a: any) => a.value).join(', ')}
              </Mono>
            ),
          },
        ]}
      />
    </SectionBox>
  );
}

/**
 * Says that a list is only partly read, so the counts and rows around it are
 * not everything. Styled like the Waypoints section's note for the same case.
 */
function InventoryNote({ text }: { text?: string }) {
  if (!text) return null;
  return (
    <Typography variant="body2" color="text.secondary" sx={{ mb: 1 }}>
      {text}
    </Typography>
  );
}

function StatCard({
  icon,
  label,
  value,
  detail,
  tone,
}: {
  icon: string;
  label: string;
  value: ReactNode;
  detail?: ReactNode;
  tone: 'ok' | 'bad' | 'warn';
}) {
  const color = tone === 'ok' ? 'success.main' : tone === 'warn' ? 'warning.main' : 'error.main';
  return (
    <Card variant="outlined">
      <CardContent>
        <Box sx={{ display: 'flex', alignItems: 'center', gap: 1, mb: 1 }}>
          <Icon icon={icon} width={20} />
          <Typography variant="overline" color="text.secondary">
            {label}
          </Typography>
        </Box>
        <Typography variant="h6" sx={{ color, wordBreak: 'break-word' }}>
          {value}
        </Typography>
        {detail && (
          <Typography variant="body2" color="text.secondary">
            {detail}
          </Typography>
        )}
      </CardContent>
    </Card>
  );
}

/** Why ztunnel or istio-cni could not be confirmed, with the namespaces set as code. */
export function DataPlaneUnknownReasons({ gap }: { gap: DataPlaneGap }) {
  return (
    <>
      {dataPlaneUnknownReasons(gap).map((reason, i) => (
        <Fragment key={reason.text}>
          {i > 0 && '; '}
          {reason.text}
          {reason.namespaces.length > 0 && <Mono>{reason.namespaces.join(', ')}</Mono>}
        </Fragment>
      ))}
    </>
  );
}

function DaemonSetCard({
  icon,
  label,
  ds,
  missingNote,
  unknown,
  loading,
  unknownDetail,
}: {
  icon: string;
  label: string;
  ds: any;
  missingNote: string;
  unknown?: boolean;
  loading?: boolean;
  /** Why a missing DaemonSet is unknown rather than absent. */
  unknownDetail?: string;
}) {
  if (loading && !ds) {
    return (
      <StatCard
        icon={icon}
        label={label}
        value="Loading…"
        detail="Checking DaemonSets"
        tone="warn"
      />
    );
  }
  if (!ds) {
    // Absent and unreadable look the same from here, so say which one it is.
    const [value, detail] = unknown
      ? ['unknown', unknownDetail || 'Could not be confirmed']
      : ['absent', missingNote];
    return <StatCard icon={icon} label={label} value={value} detail={detail} tone="warn" />;
  }
  const s = ds.jsonData?.status ?? {};
  const ready = s.numberReady ?? 0;
  const desired = s.desiredNumberScheduled ?? 0;
  return (
    <StatCard
      icon={icon}
      label={label}
      value={`${ready}/${desired}`}
      detail={ready === desired ? 'all nodes ready' : `${desired - ready} node(s) not ready`}
      tone={ready === desired && desired > 0 ? 'ok' : 'bad'}
    />
  );
}
