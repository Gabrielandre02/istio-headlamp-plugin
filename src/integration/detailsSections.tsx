import { K8s } from '@kinvolk/headlamp-plugin/lib';
import { Link, SectionBox } from '@kinvolk/headlamp-plugin/lib/CommonComponents';
import { KubeObject } from '@kinvolk/headlamp-plugin/lib/k8s/cluster';
import { Alert, Box, Chip, Typography } from '@mui/material';
import { useMemo } from 'react';
import { EnumChip, MeshBadge } from '../components/common/Badges';
import { Mono, SpecTable } from '../components/detail/Table';
import { isIncomplete, ListState, listState } from '../lib/access';
import { useMeshStatus } from '../lib/detect';
import { hostMatchesService } from '../lib/host';
import { useSidecarInjectors } from '../lib/injection';
import { REVISION, SIDECAR_INJECTION, USE_WAYPOINT } from '../lib/labels';
import { namespaceMeshState, podMeshState, proxyContainer, resolveWaypoint } from '../lib/mesh';
import { useMeshConfig } from '../lib/meshConfig';
import { EffectiveMtls, effectiveMtls } from '../lib/peerAuthScope';
import { policiesForService } from '../lib/servicePolicies';
import { detailRouteName, IstioObject } from '../resources/base';
import { DestinationRule, ServiceEntry, VirtualService } from '../resources/networking';
import { AuthorizationPolicy, PeerAuthentication } from '../resources/security';

/**
 * Istio context injected into Headlamp's own Service, Pod and Namespace pages.
 *
 * This is the reverse of the plugin's own list pages: instead of "what does
 * this DestinationRule apply to", it answers "what Istio config applies to the
 * thing I am already looking at" -- the question you otherwise answer by
 * grepping kubectl output across four resource kinds.
 */

function istioRoute(resource: IstioObject) {
  const cls = resource.constructor as any;
  return {
    routeName: detailRouteName(cls.urlSegment),
    params: { namespace: resource.metadata.namespace, name: resource.metadata.name },
  };
}

/**
 * A namespace we could not read may still carry the use-waypoint label, so an
 * object without its own label has an unknown waypoint rather than none. Only
 * the object's own label can be trusted while the namespace list is missing.
 */
function waypointUnknown(
  resource: KubeObject,
  namespaces: KubeObject[] | null,
  ns: KubeObject | null
) {
  return !resource.metadata.labels?.[USE_WAYPOINT] && (namespaces === null || ns === null);
}

function UnknownWaypoint() {
  return (
    <Typography variant="body2" color="text.secondary">
      unknown — namespace not readable
    </Typography>
  );
}

function Unreadable({ what }: { what: string }) {
  return (
    <Typography variant="body2" color="text.secondary">
      unknown — {what} not readable
    </Typography>
  );
}

function ResourceLinks({
  items,
  state,
  kind,
  gap,
}: {
  items: IstioObject[];
  /** How far the list behind `items` can be trusted. */
  state: ListState;
  /** Plural kind name, for "not readable" text. */
  kind: string;
  /** Another reason the matches may be incomplete, such as an unknown waypoint. */
  gap?: string;
}) {
  const incomplete = isIncomplete(state);
  if (items.length === 0) {
    if (state === 'loading') {
      return (
        <Typography variant="body2" color="text.disabled">
          loading…
        </Typography>
      );
    }
    if (incomplete) return <Unreadable what={kind} />;
    if (gap) {
      return (
        <Typography variant="body2" color="text.secondary">
          unknown — {gap}
        </Typography>
      );
    }
    return (
      <Typography variant="body2" color="text.disabled">
        none
      </Typography>
    );
  }
  return (
    <Box sx={{ display: 'flex', flexDirection: 'column', gap: 0.25 }}>
      {items.map(i => (
        <Link key={i.metadata.uid} {...istioRoute(i)}>
          <Mono>
            {i.metadata.namespace}/{i.metadata.name}
          </Mono>
        </Link>
      ))}
      {(incomplete || gap) && (
        // What is listed is real; more may apply that could not be seen.
        <Typography variant="caption" color="text.secondary">
          may be incomplete — {incomplete ? `some ${kind} not readable` : gap}
        </Typography>
      )}
    </Box>
  );
}

export function ServiceIstioSection({ resource }: { resource: KubeObject }) {
  const name = resource.metadata.name;
  const namespace = resource.metadata.namespace ?? '';

  const vsQuery = VirtualService.useList();
  const drQuery = DestinationRule.useList();
  const seQuery = ServiceEntry.useList();
  // Cluster-wide: mesh-wide policies sit in the root namespace, and a waypoint
  // policy sits wherever the waypoint does.
  const apQuery = AuthorizationPolicy.useList();
  const [virtualServices] = vsQuery;
  const [destinationRules] = drQuery;
  const [serviceEntries] = seQuery;
  const [policies] = apQuery;
  const states = {
    vs: listState(vsQuery),
    dr: listState(drQuery),
    se: listState(seQuery),
    ap: listState(apQuery),
  };
  const [namespaces] = K8s.ResourceClasses.Namespace.useList();
  const { rootNamespace, rootVerified, loading: meshConfigLoading } = useMeshConfig();

  const ns = (namespaces ?? []).find(n => n.metadata.name === namespace) ?? null;
  const waypoint = resolveWaypoint(resource, ns as any);
  const unknown = waypointUnknown(resource, namespaces, ns);

  const matched = useMemo(() => {
    const vs = (virtualServices ?? []).filter(v =>
      (v.spec.hosts ?? []).some(h => hostMatchesService(h, name, namespace, v.metadata.namespace))
    );
    const dr = (destinationRules ?? []).filter(d =>
      d.host ? hostMatchesService(d.host, name, namespace, d.metadata.namespace) : false
    );
    const se = (serviceEntries ?? []).filter(s =>
      (s.spec.hosts ?? []).some(h => hostMatchesService(h, name, namespace, s.metadata.namespace))
    );
    const ap = policiesForService(policies ?? [], {
      name,
      namespace,
      rootNamespace,
      waypoint:
        waypoint.name && !waypoint.disabled
          ? { name: waypoint.name, namespace: waypoint.namespace ?? namespace }
          : undefined,
    });
    return { vs, dr, se, ap };
  }, [
    virtualServices,
    destinationRules,
    serviceEntries,
    policies,
    name,
    namespace,
    rootNamespace,
    waypoint.name,
    waypoint.namespace,
    waypoint.disabled,
  ]);

  const total = matched.vs.length + matched.dr.length + matched.se.length + matched.ap.length;
  // Hiding the section when something could not be read would look like "no
  // Istio config applies here", which is the claim this section must not make.
  const rootUnconfirmed = !meshConfigLoading && !rootVerified;
  const unreadableGap = unknown
    ? 'waypoint not known (namespace not readable)'
    : rootUnconfirmed
    ? 'mesh root namespace not confirmed (mesh config not readable, or its revisions disagree)'
    : undefined;
  // A mesh-wide policy lives in the root namespace, which is not known until
  // the mesh config is read: until then the row is loading, not "none".
  const apGap =
    unreadableGap ?? (meshConfigLoading ? 'mesh root namespace not read yet' : undefined);
  const apState: ListState = meshConfigLoading && states.ap === 'complete' ? 'loading' : states.ap;
  const anyIncomplete = Boolean(unreadableGap) || Object.values(states).some(isIncomplete);
  if (total === 0 && !waypoint.name && !anyIncomplete) return null;

  return (
    <SectionBox title="Istio">
      <SpecTable
        items={[
          {
            label: 'VirtualServices routing to this host',
            value: <ResourceLinks items={matched.vs} state={states.vs} kind="VirtualServices" />,
          },
          {
            label: 'DestinationRules for this host',
            value: <ResourceLinks items={matched.dr} state={states.dr} kind="DestinationRules" />,
          },
          {
            label: 'ServiceEntries claiming this host',
            value: <ResourceLinks items={matched.se} state={states.se} kind="ServiceEntries" />,
          },
          {
            label: 'AuthorizationPolicies',
            value: (
              <ResourceLinks
                items={matched.ap}
                state={apState}
                kind="AuthorizationPolicies"
                // A policy on an inherited waypoint, or a mesh-wide one in the
                // root namespace, applies here too; neither can be found when
                // the namespace or the mesh config could not be read.
                gap={apGap}
              />
            ),
          },
          {
            label: 'Waypoint',
            value: unknown ? (
              <UnknownWaypoint />
            ) : waypoint.disabled ? (
              <Chip size="small" label="explicitly disabled" variant="outlined" />
            ) : waypoint.name ? (
              <Box sx={{ display: 'flex', alignItems: 'center', flexWrap: 'wrap', columnGap: 1 }}>
                <Link
                  routeName="gateway"
                  params={{ name: waypoint.name, namespace: waypoint.namespace ?? namespace }}
                >
                  <Mono>{waypoint.name}</Mono>
                </Link>
                <Typography variant="caption" color="text.secondary">
                  via {waypoint.source} label
                </Typography>
              </Box>
            ) : (
              <Typography variant="body2" color="text.disabled">
                none
              </Typography>
            ),
          },
        ]}
        columns={[
          {
            label: '',
            render: r => (
              <Typography variant="body2" color="text.secondary">
                {r.label}
              </Typography>
            ),
            width: '40%',
          },
          { label: ' ', render: r => r.value },
        ]}
      />
    </SectionBox>
  );
}

export function PodIstioSection({ resource }: { resource: KubeObject }) {
  const namespace = resource.metadata.namespace ?? '';
  const [namespaces] = K8s.ResourceClasses.Namespace.useList();
  const ns = (namespaces ?? []).find(n => n.metadata.name === namespace) ?? null;
  const injectors = useSidecarInjectors();

  const state = podMeshState(resource, ns as any, injectors);
  const waypoint = resolveWaypoint(resource, ns as any);
  const unknown = waypointUnknown(resource, namespaces, ns);

  const proxy = proxyContainer(resource);

  return (
    <SectionBox title="Istio">
      <SpecTable
        items={[
          { label: 'Mesh', value: <MeshBadge state={state} /> },
          {
            label: 'Reason',
            value: (
              <Typography variant="body2" color="text.secondary">
                {state.reason}
              </Typography>
            ),
          },
          ...(proxy ? [{ label: 'Proxy image', value: <Mono>{proxy.image}</Mono> }] : []),
          {
            label: 'Waypoint',
            value: unknown ? (
              <UnknownWaypoint />
            ) : waypoint.name && !waypoint.disabled ? (
              <Mono>{waypoint.name}</Mono>
            ) : (
              <Typography variant="body2" color="text.disabled">
                none
              </Typography>
            ),
          },
        ]}
        columns={[
          {
            label: '',
            render: r => (
              <Typography variant="body2" color="text.secondary">
                {r.label}
              </Typography>
            ),
            width: '40%',
          },
          { label: ' ', render: r => r.value },
        ]}
      />
    </SectionBox>
  );
}

function MtlsValue({
  mtls,
  rootNamespace,
}: {
  mtls: EffectiveMtls<PeerAuthentication>;
  rootNamespace: string;
}) {
  if (mtls.source === 'loading') {
    return (
      <Typography variant="body2" color="text.disabled">
        loading…
      </Typography>
    );
  }
  if (mtls.source === 'unknown') {
    if (mtls.unreadable === 'root-namespace') {
      return (
        <Typography variant="body2" color="text.secondary">
          unknown — mesh root namespace not confirmed (mesh config not readable, or its revisions
          disagree)
        </Typography>
      );
    }
    return (
      <Unreadable
        what={
          mtls.unreadable === 'namespace'
            ? 'PeerAuthentications'
            : `PeerAuthentications in ${rootNamespace}`
        }
      />
    );
  }
  // A namespace policy without a mode of its own inherits; say which one.
  const via = 'via' in mtls && mtls.via ? `, inherited by ${mtls.via.metadata.name}` : '';
  if (mtls.source === 'default') {
    // Policies may exist and still leave the mode to Istio's default.
    const mesh = mtls.mesh ? ` in mesh-wide policy (${mtls.mesh.metadata.name})` : '';
    return (
      <Typography variant="body2" color="text.secondary">
        {mesh || via ? `no mode set${mesh}${via}` : 'no PeerAuthentication'} — mesh default
        (PERMISSIVE)
      </Typography>
    );
  }
  return (
    <Box sx={{ display: 'flex', alignItems: 'center', flexWrap: 'wrap', columnGap: 1 }}>
      <EnumChip
        value={mtls.policy.mtlsMode}
        good={['STRICT']}
        bad={['DISABLE']}
        neutral={['UNSET', 'PERMISSIVE']}
      />
      <Typography variant="caption" color="text.secondary">
        from {mtls.source === 'namespace' ? 'this namespace' : 'mesh-wide policy'} (
        {mtls.policy.metadata.name}){via}
      </Typography>
    </Box>
  );
}

export function NamespaceIstioSection({ resource }: { resource: KubeObject }) {
  const name = resource.metadata.name;
  const { ambientEnabled } = useMeshStatus();
  const paQuery = PeerAuthentication.useList({ namespace: name });
  const { rootNamespace, rootVerified, loading: meshConfigLoading } = useMeshConfig();
  const rootPaQuery = PeerAuthentication.useList({ namespace: rootNamespace });

  const injectors = useSidecarInjectors();

  const state = namespaceMeshState(resource, injectors);
  const waypoint = resolveWaypoint(resource, resource);

  const mtls = effectiveMtls(
    { items: paQuery.items, state: listState(paQuery) },
    {
      items: rootPaQuery.items,
      state: meshConfigLoading ? 'loading' : listState(rootPaQuery),
      verified: rootVerified,
    }
  );
  // istio-injection=enabled is matched by the unrevisioned injector and wins
  // over istio.io/rev; otherwise the revision label decides.
  const byInjectionLabel = resource.metadata.labels?.[SIDECAR_INJECTION] === 'enabled';

  return (
    <SectionBox title="Istio">
      {state.mode === 'out-of-mesh' &&
        (state.injectorMissing ? (
          // Already labelled; another label would not help. What the label
          // asks for has to be installed.
          <Alert severity="warning" sx={{ mb: 2 }}>
            {byInjectionLabel ? (
              <>
                This namespace is labelled <Mono>{SIDECAR_INJECTION}=enabled</Mono>, but no sidecar
                injector selects it, so new pods start without a sidecar. That label needs a control
                plane installed without a revision, or a <Mono>default</Mono> revision tag.
              </>
            ) : (
              <>
                This namespace is labelled{' '}
                <Mono>
                  {REVISION}={state.revision}
                </Mono>
                , but no sidecar injector selects it, so new pods start without a sidecar. Install
                that revision
                {state.revision === 'default' ? ' or create a default revision tag' : ''}, or
                relabel the namespace for a revision that is installed.
              </>
            )}
          </Alert>
        ) : (
          <Alert severity="info" sx={{ mb: 2 }}>
            This namespace is not enrolled in the mesh. Label it{' '}
            <Mono>istio.io/dataplane-mode=ambient</Mono>
            {ambientEnabled ? '' : ' or istio-injection=enabled'} to enrol it.
          </Alert>
        ))}
      <SpecTable
        items={[
          { label: 'Mesh', value: <MeshBadge state={state} /> },
          {
            label: 'Reason',
            value: (
              <Typography variant="body2" color="text.secondary">
                {state.reason}
              </Typography>
            ),
          },
          {
            label: 'Revision',
            // Without an istio.io/rev label the default revision serves the
            // namespace, which a bare dash does not say.
            value:
              state.revision || (state.mode !== 'ambient' && state.mode !== 'sidecar') ? (
                <Mono>{state.revision}</Mono>
              ) : (
                <Typography variant="body2" color="text.secondary">
                  default (no {REVISION} label)
                </Typography>
              ),
          },
          {
            label: 'Default waypoint',
            value: waypoint.disabled ? (
              <Chip size="small" label={`disabled (${USE_WAYPOINT}=none)`} variant="outlined" />
            ) : waypoint.name ? (
              <Mono>{waypoint.name}</Mono>
            ) : (
              <Typography variant="body2" color="text.disabled">
                none
              </Typography>
            ),
          },
          {
            label: 'Effective mTLS',
            value: <MtlsValue mtls={mtls} rootNamespace={rootNamespace} />,
          },
        ]}
        columns={[
          {
            label: '',
            render: r => (
              <Typography variant="body2" color="text.secondary">
                {r.label}
              </Typography>
            ),
            width: '40%',
          },
          { label: ' ', render: r => r.value },
        ]}
      />
    </SectionBox>
  );
}
