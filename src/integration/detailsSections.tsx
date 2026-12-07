import { K8s } from '@kinvolk/headlamp-plugin/lib';
import { Link, SectionBox } from '@kinvolk/headlamp-plugin/lib/CommonComponents';
import { KubeObject } from '@kinvolk/headlamp-plugin/lib/k8s/cluster';
import { Alert, Box, Chip, Typography } from '@mui/material';
import { useMemo } from 'react';
import { EnumChip, MeshBadge } from '../components/common/Badges';
import { Mono, SpecTable } from '../components/detail/Table';
import { isIncomplete } from '../lib/access';
import { useMeshStatus } from '../lib/detect';
import { hostMatchesService } from '../lib/host';
import { useSidecarInjectors } from '../lib/injection';
import { waypointClassOf } from '../lib/l7decision';
import { NO_OBJECT, REVISION, SIDECAR_INJECTION, USE_WAYPOINT } from '../lib/labels';
import {
  namespaceMeshState,
  namespaceOf,
  podMeshState,
  proxyContainer,
  resolveWaypoint,
} from '../lib/mesh';
import { rootUnconfirmedWhy, useMeshConfig } from '../lib/meshConfig';
import { EffectiveMtls, effectiveMtls, namespaceWidePolicies } from '../lib/peerAuthScope';
import { LIMITED_BY_SETTINGS, limitedOnlyBySettings, ListCoverage } from '../lib/readScope';
import { policiesForService, WaypointUse, waypointUse } from '../lib/servicePolicies';
import { useCoveredList } from '../lib/useReadScope';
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

function Unreadable({ why }: { why: string }) {
  return (
    <Typography variant="body2" color="text.secondary">
      unknown — {why}
    </Typography>
  );
}

function ResourceLinks({
  items,
  list,
  kind,
  gap,
}: {
  items: IstioObject[];
  /** How far the list behind `items` can be trusted. */
  list: ListCoverage;
  /** Plural kind name, for "not readable" text. */
  kind: string;
  /** Another reason the matches may be incomplete, such as an unknown waypoint. */
  gap?: string;
}) {
  const { state } = list;
  const incomplete = isIncomplete(state);
  const bySettings = limitedOnlyBySettings(list);
  const short = bySettings ? LIMITED_BY_SETTINGS : `some ${kind} not readable`;
  if (items.length === 0) {
    if (state === 'loading') {
      return (
        <Typography variant="body2" color="text.disabled">
          loading…
        </Typography>
      );
    }
    if (incomplete)
      return <Unreadable why={bySettings ? LIMITED_BY_SETTINGS : `${kind} not readable`} />;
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
          may be incomplete — {[incomplete && short, gap].filter(Boolean).join('; ')}
        </Typography>
      )}
    </Box>
  );
}

export function ServiceIstioSection({ resource }: { resource: KubeObject }) {
  const name = resource.metadata.name;
  const namespace = resource.metadata.namespace ?? '';

  // Cluster-wide, in this Service's cluster: a host can be routed from any
  // namespace, mesh-wide policies sit in the root namespace, and a waypoint
  // policy sits wherever the waypoint does.
  const inCluster = resource.cluster ? { cluster: resource.cluster } : {};
  const vs = useCoveredList(VirtualService, inCluster);
  const dr = useCoveredList(DestinationRule, inCluster);
  const se = useCoveredList(ServiceEntry, inCluster);
  const ap = useCoveredList(AuthorizationPolicy, inCluster);
  const [virtualServices] = vs.query;
  const [destinationRules] = dr.query;
  const [serviceEntries] = se.query;
  const [policies] = ap.query;
  const states = { vs: vs.list, dr: dr.list, se: se.list, ap: ap.list };
  const [namespaces] = useCoveredList(K8s.ResourceClasses.Namespace).query;
  const meshConfig = useMeshConfig();
  const { rootNamespace, rootVerified, loading: meshConfigLoading } = meshConfig;
  const confirmedRoot = rootVerified ? rootNamespace : '';

  // The Service's own cluster: with several selected, the same names exist in each.
  const sameCluster = (o: { cluster?: string }) =>
    !resource.cluster || !o.cluster || o.cluster === resource.cluster;
  const ns = (namespaces ?? []).find(n => n.metadata.name === namespace && sameCluster(n)) ?? null;
  const waypoint = resolveWaypoint(resource, ns as any);
  const waypointNamespace = waypoint.namespace ?? namespace;
  const usesWaypoint = Boolean(waypoint.name && !waypoint.disabled);
  // Only the named waypoint, read from its own namespace in this cluster. The
  // hook always runs, so without a waypoint it asks for a name that cannot exist.
  const { query: gatewayQuery, list: gatewayList } = useCoveredList(K8s.ResourceClasses.Gateway, {
    namespace: waypointNamespace,
    fieldSelector: `metadata.name=${usesWaypoint ? waypoint.name : '-'}`,
    ...inCluster,
  });
  const gatewayState = gatewayList.state;
  // A GatewayClass may set the traffic a waypoint handles and bind its inbound
  // traffic to another listener; read only where a waypoint is used.
  const { query: classQuery, list: classList } = useCoveredList(K8s.ResourceClasses.GatewayClass, {
    ...inCluster,
    ...(usesWaypoint ? {} : { fieldSelector: NO_OBJECT }),
  });
  const waypointGateway = (gatewayQuery.items ?? []).find(
    g =>
      g.metadata.name === waypoint.name &&
      g.metadata.namespace === waypointNamespace &&
      sameCluster(g)
  );
  const use: WaypointUse | undefined = !usesWaypoint
    ? undefined
    : gatewayState === 'loading' || classList.state === 'loading'
    ? undefined
    : gatewayState !== 'complete'
    ? {
        state: 'unconfirmed',
        reason: limitedOnlyBySettings(gatewayList)
          ? LIMITED_BY_SETTINGS
          : 'its Gateway is not readable',
      }
    : !waypointGateway
    ? { state: 'bypassed', reason: 'its Gateway does not exist' }
    : waypointUse(
        waypointGateway as any,
        namespace,
        ns ? ns.metadata.labels ?? {} : null,
        waypointClassOf(
          waypointGateway as any,
          classList.state === 'complete' ? classQuery.items : null
        )
      );
  const unknown = waypointUnknown(resource, namespaces, ns);

  const matched = useMemo(() => {
    // Config from another selected cluster configures another mesh.
    const vs = (virtualServices ?? []).filter(
      v =>
        sameCluster(v) &&
        (v.spec.hosts ?? []).some(h => hostMatchesService(h, name, namespace, v.metadata.namespace))
    );
    const dr = (destinationRules ?? []).filter(
      d =>
        sameCluster(d) &&
        (d.host ? hostMatchesService(d.host, name, namespace, d.metadata.namespace) : false)
    );
    const se = (serviceEntries ?? []).filter(
      s =>
        sameCluster(s) &&
        (s.spec.hosts ?? []).some(h => hostMatchesService(h, name, namespace, s.metadata.namespace))
    );
    const ap = policiesForService((policies ?? []).filter(sameCluster), {
      name,
      namespace,
      rootNamespace: confirmedRoot,
      // Policies on the waypoint, or on its class, apply only when Service
      // traffic actually goes through it.
      waypoint:
        use?.state === 'serves'
          ? {
              name: waypoint.name!,
              namespace: waypointNamespace,
              gatewayClassName: use.gatewayClassName,
            }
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
    confirmedRoot,
    waypoint.name,
    waypointNamespace,
    resource.cluster,
    use?.state,
    use?.state === 'serves' ? use.gatewayClassName : undefined,
  ]);

  const total = matched.vs.length + matched.dr.length + matched.se.length + matched.ap.length;
  // Hiding the section when something could not be read would look like "no
  // Istio config applies here", which is the claim this section must not make.
  const rootUnconfirmed = !meshConfigLoading && !rootVerified;
  const unreadableGap = unknown
    ? 'waypoint not known (namespace not readable)'
    : use?.state === 'unconfirmed'
    ? `waypoint use not confirmed (${use.reason})`
    : rootUnconfirmed
    ? `mesh root namespace not confirmed (${rootUnconfirmedWhy(meshConfig.where)})`
    : undefined;
  // A mesh-wide policy lives in the root namespace, which is not known until
  // the mesh config is read: until then the row is loading, not "none".
  const apGap =
    unreadableGap ?? (meshConfigLoading ? 'mesh root namespace not read yet' : undefined);
  // Waiting for the mesh config or the waypoint Gateway is loading, not a gap.
  const waypointLoading =
    usesWaypoint && (gatewayState === 'loading' || classList.state === 'loading');
  const apList: ListCoverage =
    (meshConfigLoading || waypointLoading) && states.ap.state === 'complete'
      ? { ...states.ap, state: 'loading' }
      : states.ap;
  const anyIncomplete =
    Boolean(unreadableGap) || Object.values(states).some(list => isIncomplete(list.state));
  if (total === 0 && !waypoint.name && !anyIncomplete) return null;

  return (
    <SectionBox title="Istio">
      <SpecTable
        items={[
          {
            label: 'VirtualServices routing to this host',
            value: <ResourceLinks items={matched.vs} list={states.vs} kind="VirtualServices" />,
          },
          {
            label: 'DestinationRules for this host',
            value: <ResourceLinks items={matched.dr} list={states.dr} kind="DestinationRules" />,
          },
          {
            label: 'ServiceEntries claiming this host',
            value: <ResourceLinks items={matched.se} list={states.se} kind="ServiceEntries" />,
          },
          {
            label: 'AuthorizationPolicies',
            value: (
              <ResourceLinks
                items={matched.ap}
                list={apList}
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
                {use?.state === 'bypassed' && (
                  <Typography variant="caption" color="warning.main">
                    not in the path: {use.reason}, so its policies do not apply here
                  </Typography>
                )}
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
  const [namespaces] = useCoveredList(K8s.ResourceClasses.Namespace).query;
  // The Pod's own cluster: several clusters can have a namespace of that name.
  const ns = namespaceOf(resource, namespaces);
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
  limited,
  rootWhy,
}: {
  mtls: EffectiveMtls<PeerAuthentication>;
  rootNamespace: string;
  /** Only the cluster settings kept the namespace or the root from being read. */
  limited: { namespace: boolean; root: boolean };
  /** Why the root is not confirmed (`rootUnconfirmedWhy`). */
  rootWhy: string;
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
          unknown — mesh root namespace not confirmed ({rootWhy})
        </Typography>
      );
    }
    return (
      <Unreadable
        why={
          limited[mtls.unreadable === 'namespace' ? 'namespace' : 'root']
            ? LIMITED_BY_SETTINGS
            : mtls.unreadable === 'namespace'
            ? 'PeerAuthentications not readable'
            : `PeerAuthentications in ${rootNamespace} not readable`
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
  // This namespace's cluster only: the same namespace in another selected
  // cluster is another mesh, with its own policies.
  const cluster = resource.cluster ? { cluster: resource.cluster } : {};
  const { query: paQuery, list: paList } = useCoveredList(PeerAuthentication, {
    namespace: name,
    ...cluster,
  });
  const meshConfig = useMeshConfig();
  const { rootNamespace, rootVerified, loading: meshConfigLoading } = meshConfig;
  const { query: rootPaQuery, list: rootPaList } = useCoveredList(PeerAuthentication, {
    namespace: rootNamespace,
    ...cluster,
  });
  const paState = paList.state;
  const rootPaState = rootPaList.state;

  const injectors = useSidecarInjectors();

  const state = namespaceMeshState(resource, injectors);
  // One stopped istiod or several, for the warning's wording.
  const one = state.injectorStopped?.length === 1;
  const waypoint = resolveWaypoint(resource, resource);

  const mtls = effectiveMtls(
    rootVerified && rootNamespace === name
      ? { items: [], state: 'complete' }
      : { items: paQuery.items, state: paState },
    {
      items: rootPaQuery.items,
      state: meshConfigLoading ? 'loading' : rootPaState,
      verified: rootVerified,
    }
  );
  const ignoredPolicies = [
    ...(paState === 'complete'
      ? namespaceWidePolicies({ items: paQuery.items, state: 'complete' }).slice(1)
      : []),
    // Only once the root is confirmed: a guessed root's duplicates are not
    // known to be ignored, and the mTLS row already says the root is open.
    ...(!rootVerified || rootNamespace === name
      ? []
      : rootPaState === 'complete'
      ? namespaceWidePolicies({ items: rootPaQuery.items, state: 'complete' }).slice(1)
      : []),
  ];
  // istio-injection=enabled is matched by the unrevisioned injector and wins
  // over istio.io/rev; otherwise the revision label decides.
  const byInjectionLabel = resource.metadata.labels?.[SIDECAR_INJECTION] === 'enabled';

  return (
    <SectionBox title="Istio">
      {state.injectorStopped && (
        // The label is right; the control plane it names is not running.
        <Alert severity="warning" sx={{ mb: 2 }}>
          {state.injectorStoppedWebhooks === 1
            ? 'A sidecar injector that selects this namespace calls'
            : 'Sidecar injectors that select this namespace call'}{' '}
          <Mono>{state.injectorStopped.join(', ')}</Mono>, which {one ? 'is' : 'are'} scaled to
          zero, so {state.injectorEffect}. Sidecars connected to{' '}
          {one ? 'that istiod' : 'those istiods'} get no configuration updates. Scale{' '}
          {one ? 'it' : 'them'} up, or relabel the namespace for a revision that runs.
        </Alert>
      )}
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
            value: (
              <Box>
                <MtlsValue
                  mtls={mtls}
                  rootNamespace={rootNamespace}
                  limited={{
                    namespace: limitedOnlyBySettings(paList),
                    root: limitedOnlyBySettings(rootPaList),
                  }}
                  rootWhy={rootUnconfirmedWhy(meshConfig.where)}
                />
                {ignoredPolicies.length > 0 && (
                  <Typography variant="caption" color="text.secondary">
                    Ignored newer PeerAuthentications:{' '}
                    {ignoredPolicies
                      .map(p => `${p.metadata.namespace}/${p.metadata.name}`)
                      .join(', ')}
                  </Typography>
                )}
              </Box>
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
