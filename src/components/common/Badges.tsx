import { Icon } from '@iconify/react';
import { Router } from '@kinvolk/headlamp-plugin/lib';
import { Box, Chip, Link as MuiLink, Tooltip, Typography } from '@mui/material';
import { ReactNode } from 'react';
import { Link as RouterLink } from 'react-router-dom';
import { meshBadgeText, MeshMode, MeshState } from '../../lib/mesh';
import {
  AppliesToScope,
  appliesToScope,
  MeshRoot,
  rootUnconfirmedNote,
} from '../../lib/policyScope';
import { IstioObject } from '../../resources/base';
import { LabelPairs } from './SpecSection';

export const MESH_STYLE: Record<
  MeshMode,
  { label: string; color: 'success' | 'info' | 'default' | 'warning'; icon: string }
> = {
  ambient: { label: 'Ambient', color: 'success', icon: 'mdi:waves' },
  sidecar: { label: 'Sidecar', color: 'info', icon: 'mdi:car-side' },
  infra: { label: 'Istio infra', color: 'default', icon: 'mdi:cog-outline' },
  'out-of-mesh': { label: 'Out of mesh', color: 'default', icon: 'mdi:link-variant-off' },
  unknown: { label: 'Unknown', color: 'warning', icon: 'mdi:help-circle-outline' },
};

/** Compact indicator of how a workload or namespace participates in the mesh. */
export function MeshBadge({ state }: { state: MeshState }) {
  const style = MESH_STYLE[state.mode];
  const { label, tone } = meshBadgeText(state, style.label);
  return (
    <Tooltip title={state.reason}>
      <Chip
        size="small"
        // The reason says why a badge warns.
        color={tone === 'warning' ? 'warning' : tone === 'plain' ? 'default' : style.color}
        variant={state.mode === 'out-of-mesh' || state.mode === 'infra' ? 'outlined' : 'filled'}
        icon={<Icon icon={style.icon} width={16} />}
        label={label}
      />
    </Tooltip>
  );
}

/**
 * How an Istio resource selects the workloads it affects.
 *
 * Ambient-era resources attach through `targetRefs` (a Gateway API style
 * reference to a Service or waypoint Gateway), while sidecar-era ones use a
 * label selector. Showing which mechanism is in play, and that "neither" means
 * namespace-wide, removes most of the guesswork around policy scope. In the
 * mesh root namespace the same fields can reach every namespace, depending on
 * the kind; `appliesToScope` holds those rules.
 */
export function AppliesTo({
  resource,
  root,
  note,
}: {
  resource: IstioObject;
  root: MeshRoot;
  /** Shown under the scope, for what the kind alone cannot say. */
  note?: ReactNode;
}) {
  const scope = appliesToScope({
    kind: (resource.constructor as { kind?: string }).kind,
    namespace: resource.metadata.namespace ?? '',
    attachment: resource.attachmentKind,
    labels: resource.selectorLabels,
    root,
  });
  return (
    <Box>
      <ScopeView scope={scope} resource={resource} root={root} />
      {note}
    </Box>
  );
}

function ScopeView({
  scope,
  resource,
  root,
}: {
  scope: AppliesToScope;
  resource: IstioObject;
  root: MeshRoot;
}) {
  const rootNote = rootUnconfirmedNote(root, resource.metadata.namespace);
  const caption = (text: string) => (
    <Typography variant="body2" color="text.secondary" sx={{ mb: 0.5 }}>
      {text}
    </Typography>
  );
  switch (scope.type) {
    case 'targetRef':
      return (
        <Box sx={{ display: 'flex', flexDirection: 'column', gap: 0.5 }}>
          {resource.targetRefs.map((ref, i) => (
            <TargetRefChip key={i} refObj={ref} fallbackNamespace={resource.metadata.namespace} />
          ))}
        </Box>
      );
    case 'pending':
      return (
        <Typography variant="body2" color="text.disabled">
          Checking the mesh root namespace…
        </Typography>
      );
    case 'namespace':
      return (
        <Box>
          <Typography variant="body2">
            All workloads in namespace <b>{scope.namespace}</b>
          </Typography>
          {scope.rootUnconfirmed && caption(rootNote)}
        </Box>
      );
    case 'selector':
      return (
        <Box>
          <Typography variant="body2" color="text.secondary" sx={{ mb: 0.5 }}>
            Workloads in <b>{scope.namespace}</b> matching:
          </Typography>
          <LabelPairs labels={scope.labels} />
          {scope.rootUnconfirmed && caption(rootNote)}
        </Box>
      );
    case 'mesh':
      return <Typography variant="body2">All applicable workloads across the mesh</Typography>;
    case 'sidecar-default':
      return (
        <Typography variant="body2">
          Mesh default for sidecars in namespaces without a Sidecar of their own
        </Typography>
      );
    case 'mesh-selector':
      return (
        <Box>
          {caption('Workloads in every namespace matching:')}
          <LabelPairs labels={scope.labels} />
        </Box>
      );
    case 'ignored':
      return (
        <Box>
          {caption(
            'Ignored: Istio drops a workload selector on this kind in the mesh root namespace.'
          )}
          <LabelPairs labels={scope.labels} />
        </Box>
      );
    case 'version-dependent':
      return (
        <Box>
          {caption(
            'Istio 1.32 and later: matching workloads in every namespace, unless a workload-specific ProxyConfig in their own namespace takes precedence. Earlier versions match only the root namespace.'
          )}
          <LabelPairs labels={scope.labels} />
        </Box>
      );
  }
}

export function TargetRefChip({
  refObj,
  fallbackNamespace,
}: {
  refObj: { group?: string; kind?: string; name?: string; namespace?: string };
  fallbackNamespace?: string;
}) {
  const ns = refObj.namespace ?? fallbackNamespace;
  const label = `${refObj.kind ?? 'Unknown'}/${refObj.name ?? '?'}`;

  if (refObj.kind === 'Service' && refObj.name && ns) {
    return (
      <MuiLink
        component={RouterLink}
        to={Router.createRouteURL('service', { name: refObj.name, namespace: ns })}
        underline="none"
        color="inherit"
      >
        <Chip
          size="small"
          icon={<Icon icon="mdi:kubernetes" width={16} />}
          label={label}
          variant="outlined"
          clickable
        />
      </MuiLink>
    );
  }
  if (refObj.kind === 'Gateway' && refObj.name && ns) {
    return (
      <MuiLink
        component={RouterLink}
        to={Router.createRouteURL('gateway', { name: refObj.name, namespace: ns })}
        underline="none"
        color="inherit"
      >
        <Chip
          size="small"
          icon={<Icon icon="mdi:door-open" width={16} />}
          label={label}
          variant="outlined"
          clickable
        />
      </MuiLink>
    );
  }
  return <Chip size="small" label={label} variant="outlined" />;
}

/** Colour-coded chip for enum-ish spec values (mTLS mode, resolution, action). */
export function EnumChip({
  value,
  good,
  bad,
  neutral,
}: {
  value?: string;
  good?: string[];
  bad?: string[];
  neutral?: string[];
}) {
  if (!value) {
    return (
      <Typography component="span" variant="body2" color="text.disabled">
        —
      </Typography>
    );
  }
  let color: 'success' | 'error' | 'default' | 'info' = 'info';
  if (good?.includes(value)) color = 'success';
  else if (bad?.includes(value)) color = 'error';
  else if (neutral?.includes(value)) color = 'default';
  return (
    <Chip
      size="small"
      label={value}
      color={color}
      variant="outlined"
      sx={{ fontFamily: 'monospace' }}
    />
  );
}
