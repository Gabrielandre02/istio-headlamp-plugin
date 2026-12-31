import { SectionBox } from '@kinvolk/headlamp-plugin/lib/CommonComponents';
import { Box, Chip, Typography } from '@mui/material';
import { ReactNode } from 'react';
import { meshExportTo } from '../../lib/meshConfigParse';
import { describeHttpMatch, MatchContext } from '../../lib/virtualServiceMatch';
import { describeDestinationShares } from '../../lib/virtualServiceWeights';
import { describeExportTo } from '../../resources/base';
import { VirtualService } from '../../resources/networking';
import { HttpMatchRequest, HTTPRoute, HTTPRouteDestination, L4Route } from '../../resources/types';
import { HostLink, HostList } from '../common/HostLink';
import { InlineSpec } from '../common/InlineSpec';
import { ChipList, Row } from '../common/SpecSection';
import { itemPath } from '../common/SpecTree';
import { MeshDefault } from './MeshDefault';
import { Mono, SpecTable } from './Table';

export function virtualServiceHeaderInfo(vs: VirtualService): Row[] {
  return [
    {
      name: 'Hosts',
      value: <HostList hosts={vs.spec.hosts} namespace={vs.metadata.namespace} />,
      hideIfEmpty: false,
    },
    {
      name: 'Gateways',
      // A delegate's own gateways are ignored: the root that delegates to it decides.
      value: isDelegate(vs) ? (
        'set by the root VirtualService (delegate)'
      ) : vs.spec.gateways?.length ? (
        <ChipList items={vs.spec.gateways} />
      ) : (
        'mesh (default)'
      ),
      hideIfEmpty: false,
    },
    { name: 'Routes', value: `${vs.routeCount} (${describeRouteKinds(vs)})`, hideIfEmpty: false },
    {
      name: 'Export to',
      value: vs.spec.exportTo?.length ? (
        describeExportTo(vs.spec.exportTo)
      ) : (
        <MeshDefault
          cluster={vs.cluster}
          valueOf={mesh => describeExportTo(meshExportTo(mesh, 'VirtualService'))}
        />
      ),
    },
  ];
}

/** A delegate VirtualService has no hosts of its own; a root one routes to it. */
function isDelegate(vs: VirtualService): boolean {
  return !vs.spec.hosts?.length;
}

function describeRouteKinds(vs: VirtualService): string {
  const parts: string[] = [];
  if (vs.spec.http?.length) parts.push(`${vs.spec.http.length} HTTP`);
  if (vs.spec.tls?.length) parts.push(`${vs.spec.tls.length} TLS`);
  if (vs.spec.tcp?.length) parts.push(`${vs.spec.tcp.length} TCP`);
  return parts.join(', ') || 'none';
}

export function virtualServiceSections(vs: VirtualService): ReactNode[] {
  const ns = vs.metadata.namespace;

  return [
    vs.spec.http?.length ? <HttpRoutesSection key="http" vs={vs} /> : null,

    vs.spec.tls?.length ? (
      <L4Section key="tls" title="TLS routes" routes={vs.spec.tls} namespace={ns} />
    ) : null,
    vs.spec.tcp?.length ? (
      <L4Section key="tcp" title="TCP routes" routes={vs.spec.tcp} namespace={ns} />
    ) : null,
  ];
}

function HttpRoutesSection({ vs }: { vs: VirtualService }) {
  // How a source selector reads depends on the proxy that builds the route,
  // which the VirtualService's gateways decide; nothing is looked up in the cluster.
  const context: MatchContext = { gateways: vs.spec.gateways, delegate: isDelegate(vs) };
  const ns = vs.metadata.namespace;
  const http = vs.spec.http ?? [];
  return (
    <SectionBox title={`HTTP routes (${http.length})`}>
      <Typography variant="body2" color="text.secondary" sx={{ mb: 1 }}>
        Evaluated top to bottom; the first matching rule wins.
        {context.delegate &&
          ' As a delegate, these rules are merged into the root VirtualService that delegates to it, and its gateways decide which proxies read them.'}
      </Typography>
      <SpecTable
        items={http}
        columns={[
          { label: '#', render: (_r, i) => <Mono>{i}</Mono>, width: '3rem' },
          {
            label: 'Name',
            render: r => (
              <Box sx={{ whiteSpace: 'nowrap' }}>
                <Mono>{r.name}</Mono>
              </Box>
            ),
          },
          {
            label: 'Match',
            render: r => <MatchSummary match={r.match} context={context} />,
          },
          { label: 'Destination', render: r => <DestinationSummary route={r} namespace={ns} /> },
          { label: 'Resilience', render: r => <ResilienceSummary route={r} /> },
        ]}
      />
    </SectionBox>
  );
}

function L4Section({
  title,
  routes,
  namespace,
}: {
  title: string;
  routes: L4Route[];
  namespace?: string;
}) {
  return (
    <SectionBox title={`${title} (${routes.length})`}>
      <SpecTable
        items={routes}
        columns={[
          { label: '#', render: (_r, i) => <Mono>{i}</Mono>, width: '3rem' },
          {
            label: 'Match',
            render: r =>
              r.match?.length ? (
                <Box sx={{ maxWidth: 420 }}>
                  <InlineSpec value={r.match} path={['match']} />
                </Box>
              ) : (
                <Typography variant="body2" color="text.disabled">
                  any
                </Typography>
              ),
          },
          {
            label: 'Destination',
            render: r => <DestinationSummary route={r} namespace={namespace} />,
          },
        ]}
      />
    </SectionBox>
  );
}

/** Condenses a match block without hiding predicates that this summary does not recognize. */
function MatchSummary({ match, context }: { match?: HttpMatchRequest[]; context: MatchContext }) {
  if (!match || match.length === 0) {
    return (
      <Typography variant="body2" color="text.disabled">
        any request
      </Typography>
    );
  }
  return (
    <Box sx={{ display: 'flex', flexDirection: 'column', gap: 0.5 }}>
      {match.map((m, i) => {
        const { conditions, unhandled, metadata, warnings } = describeHttpMatch(m, context);
        return (
          <Box key={i} sx={{ display: 'flex', flexWrap: 'wrap', gap: 0.5, alignItems: 'center' }}>
            {i > 0 && (
              <Typography variant="caption" color="text.disabled">
                or
              </Typography>
            )}
            {conditions.map((condition, j) => (
              <Chip
                key={j}
                size="small"
                label={condition}
                variant="outlined"
                sx={{ fontFamily: 'monospace' }}
              />
            ))}
            {Object.keys(unhandled).length > 0 && (
              <Box sx={{ maxWidth: 420 }}>
                <InlineSpec value={unhandled} path={itemPath(['match'])} />
              </Box>
            )}
            {conditions.length === 0 && Object.keys(unhandled).length === 0 && (
              <Typography variant="body2" color="text.disabled">
                no conditions specified
              </Typography>
            )}
            {metadata.map((item, j) => (
              <Typography key={j} variant="caption" color="text.secondary">
                {item}
              </Typography>
            ))}
            {warnings.map((item, j) => (
              <Typography key={`w${j}`} variant="caption" color="warning.main">
                {item}
              </Typography>
            ))}
          </Box>
        );
      })}
    </Box>
  );
}

function DestinationSummary({
  route,
  namespace,
}: {
  route: {
    route?: HTTPRouteDestination[];
    redirect?: unknown;
    directResponse?: unknown;
    delegate?: { name?: string; namespace?: string };
  };
  namespace?: string;
}) {
  if (route.redirect) return <Chip size="small" label="redirect" color="info" variant="outlined" />;
  if (route.directResponse)
    return <Chip size="small" label="direct response" color="info" variant="outlined" />;
  if (route.delegate) {
    return (
      <Chip
        size="small"
        label={`delegate → ${route.delegate.name}`}
        color="info"
        variant="outlined"
      />
    );
  }
  if (!route.route?.length) {
    return (
      <Typography variant="body2" color="text.disabled">
        —
      </Typography>
    );
  }
  const shares = describeDestinationShares(route.route);
  return (
    <Box sx={{ display: 'flex', flexDirection: 'column', gap: 0.5 }}>
      {route.route.map((d, i) => (
        <Box key={i} sx={{ display: 'flex', alignItems: 'center', gap: 0.75, flexWrap: 'wrap' }}>
          {d?.destination?.host && <HostLink host={d.destination.host} namespace={namespace} />}
          {d?.destination?.subset && (
            <Chip size="small" label={`subset: ${d.destination.subset}`} variant="outlined" />
          )}
          {d?.destination?.port?.number && <Mono>:{d.destination.port.number}</Mono>}
          <Chip size="small" label={shares[i]} />
        </Box>
      ))}
    </Box>
  );
}

function ResilienceSummary({ route }: { route: HTTPRoute }) {
  const bits: ReactNode[] = [];
  if (route.timeout)
    bits.push(<Chip key="t" size="small" label={`timeout ${route.timeout}`} variant="outlined" />);
  if (route.retries) {
    bits.push(
      <Chip
        key="r"
        size="small"
        label={`retries ${route.retries.attempts ?? '?'}${
          route.retries.perTryTimeout ? ` @${route.retries.perTryTimeout}` : ''
        }`}
        variant="outlined"
      />
    );
  }
  if (route.fault)
    bits.push(
      <Chip key="f" size="small" color="warning" label="fault injection" variant="outlined" />
    );
  if (route.mirror || route.mirrors)
    bits.push(<Chip key="m" size="small" label="mirror" variant="outlined" />);
  if (route.corsPolicy) bits.push(<Chip key="c" size="small" label="CORS" variant="outlined" />);

  if (bits.length === 0) {
    return (
      <Typography variant="body2" color="text.disabled">
        —
      </Typography>
    );
  }
  return <Box sx={{ display: 'flex', flexWrap: 'wrap', gap: 0.5 }}>{bits}</Box>;
}
