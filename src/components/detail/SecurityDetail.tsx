import { Icon } from '@iconify/react';
import { Link, SectionBox } from '@kinvolk/headlamp-plugin/lib/CommonComponents';
import { Box, Chip, IconButton, InputAdornment, TextField, Typography } from '@mui/material';
import { ReactNode, useState } from 'react';
import {
  attachmentKind,
  ignoredTrustDomainEffects,
  normaliseTargetRefs,
  ruleMatches,
  trustDomainUse,
  usesTrustDomains,
  ztunnelTrustDomainGaps,
} from '../../lib/analyze';
import { istiodVersion } from '../../lib/controlPlaneParse';
import { useMeshStatus } from '../../lib/detect';
import {
  DEFAULT_TOKEN_LOCATIONS,
  jwksSource,
  NO_UPSTREAM_OUTPUT,
  spaceDelimitedClaims,
  tokenLocations,
  upstreamOutputs,
} from '../../lib/jwtRule';
import { useL7Coverage } from '../../lib/l7coverage';
import { istiodTrustDomainSupport } from '../../lib/l7decision';
import { DRY_RUN_ANNOTATION, isDryRun } from '../../lib/l7decision';
import { ambientPodsNote, enforcementLabel, sidecarSummary } from '../../lib/l7label';
import { WAYPOINT_FOR } from '../../lib/labels';
import { useMeshConfig } from '../../lib/meshConfig';
import {
  peerAuthenticationScope,
  peerAuthPrecedence,
  siblingsUnreadWhy,
} from '../../lib/peerAuthScope';
import { appliesToScope, knownRoot, MeshRoot, meshRoot } from '../../lib/policyScope';
import { limitedOnlyBySettings } from '../../lib/readScope';
import { useCoveredList } from '../../lib/useReadScope';
import {
  AuthorizationPolicy,
  AuthorizationPolicySpec,
  PeerAuthentication,
  RequestAuthentication,
} from '../../resources/security';
import { AuthorizationRule } from '../../resources/types';
import { EnumChip } from '../common/Badges';
import { ChipList, ConfigWarning, Row, TextList } from '../common/SpecSection';
import { RuleConditionCell, RuleOperationCell, RuleSourceCell } from './RuleCells';
import { Mono, SpecTable } from './Table';

/* ------------------------------ AuthorizationPolicy ------------------------------ */

export function authorizationPolicyHeaderInfo(ap: AuthorizationPolicy): Row[] {
  return [
    {
      name: 'Action',
      value: (
        <EnumChip value={ap.action} good={['ALLOW']} bad={['DENY']} neutral={['AUDIT', 'CUSTOM']} />
      ),
      hideIfEmpty: false,
    },
    { name: 'Rules', value: String(ap.ruleCount), hideIfEmpty: false },
    { name: 'Enforcement layer', value: <EnforcementChip policy={ap} />, hideIfEmpty: false },
    { name: 'Provider', value: ap.spec.provider?.name },
  ];
}

export function authorizationPolicySections(ap: AuthorizationPolicy): ReactNode[] {
  return [
    <L7Check key="l7" policy={ap} />,
    <TrustDomainCheck key="trust-domains" policy={ap} />,
    <RulesSection key="rules" rules={ap.spec.rules} action={ap.action} />,
  ];
}

/**
 * What the proxies do with the policy's trust domains, for the istiod version
 * the cluster runs. Nothing for a dry-run policy, which ztunnel does not get by
 * default, nor for one ztunnel never gets (targetRef, AUDIT, CUSTOM). Nothing
 * while istiod is still being read: an empty list then is no unreadable version.
 */
function TrustDomainCheck({ policy }: { policy: AuthorizationPolicy }) {
  const meshStatus = useMeshStatus(policy.cluster);
  const { istiod, controlPlaneLoading, istiodListState } = meshStatus;
  const action = policy.action;
  const rules = policy.spec.rules;
  if (
    controlPlaneLoading ||
    istiodListState === 'loading' ||
    isDryRun(policy.metadata.annotations?.[DRY_RUN_ANNOTATION]) ||
    policy.attachmentKind === 'targetRef' ||
    (action !== 'ALLOW' && action !== 'DENY') ||
    !usesTrustDomains(rules)
  ) {
    return null;
  }
  const support = istiodTrustDomainSupport(meshStatus);
  const version = istiodVersion(istiod);
  const fixed = 'istiod 1.30.9, 1.31.5 and 1.32.1';
  const list = (indexes: number[]) => indexes.map(i => `rules[${i}]`).join(', ');

  if (support === 'ignored') {
    return (
      <ConfigWarning severity="error" title="No proxy enforces these trust domains">
        <Typography variant="body2">
          istiod {version} reads trust domains for no proxy: sidecars and waypoints get them from
          1.30.2 and 1.31.0, and ztunnel from {fixed} (GHSA-2crx-44xc-8wq7). It{' '}
          {ignoredTrustDomainEffects(action, rules).join(', and it ')}. Moving the policy to a
          waypoint does not change this.
        </Typography>
      </ConfigWarning>
    );
  }
  if (support === 'unpatched') {
    const use = trustDomainUse(rules);
    const effects = [
      use.source &&
        `leaves trustDomains and notTrustDomains out of what it sends ztunnel, so ${
          action === 'ALLOW'
            ? 'an ALLOW rule admits any trust domain'
            : 'a DENY rule does not check them'
        }`,
      use.condition && 'sends source.trustDomain as an HTTP attribute, which ztunnel cannot check',
    ].filter(Boolean);
    return (
      <ConfigWarning severity="error" title="ztunnel does not enforce these trust domains">
        <Typography variant="body2">
          istiod {version} predates the fix in {fixed} (GHSA-2crx-44xc-8wq7). In ambient mode it{' '}
          {effects.join(', and it ')}. Sidecars and waypoints read them.
        </Typography>
      </ConfigWarning>
    );
  }
  const gaps =
    support === 'patched' ? ztunnelTrustDomainGaps(action, policy.attachmentKind, rules) : null;
  if (support === 'unknown') {
    return (
      <ConfigWarning severity="warning" title="Trust domain support is unconfirmed">
        <Typography variant="body2">
          In ambient mode, ztunnel enforces trust domains only with {fixed} or later
          (GHSA-2crx-44xc-8wq7); before, it ignores <Mono>trustDomains</Mono> and{' '}
          <Mono>notTrustDomains</Mono> and treats <Mono>source.trustDomain</Mono> as HTTP. Sidecars
          and waypoints read them only from istiod 1.30.2 and 1.31.0. The version of the istiod that
          serves the mesh could not be read, or the istiods in this cluster differ.
        </Typography>
      </ConfigWarning>
    );
  }
  if (!gaps) return null;
  return (
    <ConfigWarning severity="warning" title="ztunnel cannot enforce some trust domains as written">
      <Typography variant="body2">
        In ambient mode, istiod turns trust domains into principal matches for ztunnel. It can do
        that only for <Mono>*</Mono>, an exact trust domain or one trailing wildcard, and next to{' '}
        <Mono>principals</Mono> only when they are exact and in one of the trust domains. Not
        expressible: {gaps.paths.join(', ')}.{' '}
        {gaps.effect === 'omitted'
          ? `In this ALLOW policy, ztunnel omits ${list(
              gaps.changed
            )}, which allows less than written.`
          : [
              gaps.changed.length
                ? `In this DENY policy, ztunnel matches ${list(
                    gaps.changed
                  )} against any peer identity, or without the trust domains, which denies more than written.`
                : '',
              gaps.inert.length
                ? `${list(gaps.inert)} match${
                    gaps.inert.length === 1 ? 'es' : ''
                  } nothing at ztunnel in any case.`
                : '',
            ]
              .filter(Boolean)
              .join(' ')}
      </Typography>
    </ConfigWarning>
  );
}

/** Shows where the policy is enforced, or why its attachment cannot be confirmed. */
function EnforcementChip({ policy }: { policy: AuthorizationPolicy }) {
  const { label, color } = enforcementLabel(useL7Coverage(policy));
  return <Chip size="small" color={color} label={label} variant="outlined" />;
}

function L7Check({ policy }: { policy: AuthorizationPolicy }) {
  const coverage = useL7Coverage(policy);

  if (coverage.state === 'l4') return null;

  if (coverage.state === 'dry-run') {
    return (
      <ConfigWarning severity="info" title="This policy has the dry-run annotation">
        <Typography variant="body2">
          <Mono>istio.io/dry-run</Mono> is set. Sidecars and waypoints only log what this policy
          would decide. In ambient mode it depends on the Istio version and settings: by default
          istiod does not hand dry-run policies to ztunnel, and with that feature on, ztunnel before
          1.29 may enforce them. Check those before relying on this policy either way.
        </Typography>
      </ConfigWarning>
    );
  }

  if (coverage.state === 'selected') {
    const enforced = coverage.envoyPods + coverage.ambientPods > 0;
    return (
      <ConfigWarning
        severity={coverage.ambientPods || !enforced ? 'warning' : 'info'}
        title="Mesh-wide selector: observed data planes"
      >
        <Typography variant="body2">
          {!enforced
            ? 'No currently matching Pod enforces this policy.'
            : coverage.envoyPods === 0
            ? `The currently matching Pods include ${coverage.ambientPods} in ambient mode and none with Envoy.`
            : `The currently matching Pods include ${coverage.envoyPods} with Envoy${
                coverage.ambientPods > 0 ? ` and ${coverage.ambientPods} in ambient mode` : ''
              }. Envoy enforces this policy's L7 rules on its Pods.`}
        </Typography>
        {coverage.outsidePods > 0 && (
          <Typography variant="body2" sx={{ mt: 1 }}>
            {coverage.outsidePods} matching Pods are outside the mesh, so this policy does not reach
            them.
          </Typography>
        )}
        {coverage.skippedPods > 0 && (
          <Typography variant="body2" sx={{ mt: 1 }}>
            {coverage.skippedPods} matching Pods are Istio components that do not take selector
            policies: waypoints need a targetRef, and ztunnel, istiod and CNI are not workloads.
          </Typography>
        )}
        {coverage.ambientCoverage && (
          <Typography variant="body2" sx={{ mt: 1 }}>
            On ambient Pods: {enforcementLabel(coverage.ambientCoverage).label}.
          </Typography>
        )}
        <Typography variant="body2" sx={{ mt: 1 }}>
          This is based on the Pods visible now; new matching Pods may use a different data plane.
        </Typography>
      </ConfigWarning>
    );
  }

  if (coverage.state === 'sidecar') {
    // An L4 ALLOW or DENY never gets here; with no L7 attribute this is an
    // AUDIT or CUSTOM policy, which still needs saying when pods may differ.
    if (
      coverage.requirements.length === 0 &&
      !coverage.ambientPods &&
      !coverage.injectorUnverified &&
      !coverage.injectorStopped &&
      !coverage.injectorUnchecked
    ) {
      return null;
    }
    return (
      <ConfigWarning
        severity={
          coverage.ambientPods ||
          coverage.injectorUnverified ||
          coverage.injectorStopped ||
          coverage.injectorUnchecked
            ? 'warning'
            : 'info'
        }
        title={
          coverage.requirements.length ? 'This policy uses L7 attributes' : 'Sidecar enforcement'
        }
      >
        <Typography variant="body2">
          {sidecarSummary(coverage)}
          {coverage.requirements.length > 0 && (
            <>
              {' '}
              Fields requiring L7: <Mono>{coverage.requirements.join(', ')}</Mono>
            </>
          )}
        </Typography>
        {coverage.ambientPods && (
          <Typography variant="body2" sx={{ mt: 1 }}>
            {ambientPodsNote(coverage.action, coverage.ambientUnconfirmed)}
          </Typography>
        )}
        {coverage.scope !== 'mesh' && (
          <Typography variant="body2" sx={{ mt: 1 }}>
            {namespaceBasis}
          </Typography>
        )}
      </ConfigWarning>
    );
  }

  if (coverage.state === 'covered') {
    return (
      <ConfigWarning severity="success" title={`Policy is attached to the ${coverage.through}`}>
        <Typography variant="body2">
          {coverage.through === 'waypoint'
            ? 'The targeted Services are configured to use programmed waypoints: '
            : 'The targeted Gateways have programmed addresses: '}
          <Mono>{coverage.via.join(', ')}</Mono>. The policy applies to traffic that actually
          reaches those proxies; traffic bypassing them is not covered by this check.
        </Typography>
      </ConfigWarning>
    );
  }

  if (coverage.state === 'dangling') {
    return (
      <ConfigWarning severity="error" title={`Target ${coverage.targetKind} not found`}>
        <Typography variant="body2">
          <Mono>{coverage.missing.join(', ')}</Mono> does not exist in this cluster, so this policy
          cannot be enforced for those targets. Other targets may still be enforced.
        </Typography>
      </ConfigWarning>
    );
  }

  if (coverage.state === 'unknown') {
    return (
      <ConfigWarning severity="info" title="Enforcement cannot be determined">
        <Typography variant="body2">
          {coverage.requirements.length
            ? 'This policy uses L7 attributes, but '
            : 'For this policy, '}
          {coverage.reason}. This page cannot confirm whether it is enforced.
        </Typography>
      </ConfigWarning>
    );
  }

  // A targetRef is how a policy reaches a waypoint, so Services with none leave
  // it bound to nothing: istiod never hands it to ztunnel, and the traffic the
  // author meant to restrict is simply unpoliced.
  if (coverage.state === 'unenforced') {
    return (
      <ConfigWarning severity="warning" title="This policy is not enforced for these Services">
        <Typography variant="body2" sx={{ mb: 1 }}>
          A <Mono>targetRef</Mono> is what puts a policy on a waypoint.{' '}
          <Mono>{coverage.services.join(', ')}</Mono>{' '}
          {coverage.services.length === 1 ? 'does' : 'do'} not route through a waypoint that handles
          Service traffic.
          {!!coverage.incompatibleWaypoints?.length && (
            <>
              {' '}
              <Mono>{coverage.incompatibleWaypoints.join(', ')}</Mono>{' '}
              {coverage.incompatibleWaypoints.length === 1 ? 'handles' : 'handle'} workload traffic
              only (<Mono>{WAYPOINT_FOR}</Mono> is not <Mono>service</Mono> or <Mono>all</Mono>).
            </>
          )}
          {!!coverage.refusingWaypoints?.length && (
            <>
              {' '}
              <Mono>{coverage.refusingWaypoints.join(', ')}</Mono>{' '}
              {coverage.refusingWaypoints.length === 1 ? 'does' : 'do'} not admit Services from this
              namespace: <Mono>allowedRoutes</Mono> leave it out.
            </>
          )}{' '}
          The policy is not enforced for those targets
          {coverage.requirements.length ? ', leaving these conditions unchecked:' : '.'}
        </Typography>
        {coverage.requirements.length > 0 && (
          <Box component="ul" sx={{ m: 0, pl: 2.5 }}>
            {coverage.requirements.map(r => (
              <li key={r}>
                <Mono>{r}</Mono>
              </li>
            ))}
          </Box>
        )}
        <Typography variant="body2" sx={{ mt: 1 }}>
          Traffic to those Services is not blocked by this policy; another AuthorizationPolicy may
          still block it. Enrol those Services with a waypoint that handles Service traffic —
          pointing <Mono>targetRefs</Mono> at a waypoint Gateway does not help while the Service
          itself routes past it. To enforce an L4 policy at ztunnel, target workloads with a
          selector instead of a <Mono>targetRef</Mono>.
        </Typography>
      </ConfigWarning>
    );
  }

  const meshNote =
    coverage.scope === 'mesh'
      ? ' This is a mesh-wide policy: this applies to workloads in ambient mode, while sidecar workloads enforce it themselves.'
      : '';
  const requirementList = (
    <Box component="ul" sx={{ m: 0, pl: 2.5 }}>
      {coverage.requirements.map(r => (
        <li key={r}>
          <Mono>{r}</Mono>
        </li>
      ))}
    </Box>
  );
  const fix = (
    <Typography variant="body2" sx={{ mt: 1 }}>
      Attach the policy to a waypoint with <Mono>targetRefs</Mono>, pointing at the waypoint Gateway
      or at a Service enrolled with one. A <Mono>selector</Mono> cannot do this: only a targetRef
      puts a policy on a waypoint. Otherwise restrict the policy to L4 attributes (ports,
      principals, namespaces, service accounts, IP blocks).
    </Typography>
  );
  const rules = (indexes: number[]) => indexes.map(i => `rules[${i}]`).join(', ');
  const verb = (indexes: number[], one: string, many: string) =>
    indexes.length === 1 ? one : many;
  const because = (
    <>
      In ambient mode ztunnel enforces L4 only, and it enforces this policy because{' '}
      {coverage.reason}.
    </>
  );
  // Mesh-wide policies are already qualified by meshNote.
  const basis =
    coverage.scope === 'mesh' ? null : (
      <Typography variant="body2" sx={{ mt: 1 }}>
        {namespaceBasis}
      </Typography>
    );

  // AUDIT and CUSTOM never reach ztunnel: istiod rejects them for it.
  if (coverage.state === 'ztunnel-unsupported') {
    return (
      <ConfigWarning
        severity="error"
        title={`ztunnel does not enforce ${coverage.action} policies`}
      >
        <Typography variant="body2">
          ztunnel would be the one to enforce this policy, because {coverage.reason}. But istiod
          does not hand <Mono>{coverage.action}</Mono> policies to ztunnel, so nothing enforces it
          for workloads in ambient mode.{meshNote} Attach it to a waypoint with{' '}
          <Mono>targetRefs</Mono> instead.
        </Typography>
        {basis}
      </ConfigWarning>
    );
  }

  // A DENY rule loses its L7 attributes at ztunnel rather than failing
  // closed: with nothing left it blocks nothing, and what is left of it can
  // block more than written. Rules are OR'd, so what one rule loses or gains
  // may already be covered by another; only `none` and `all` say what the
  // traffic gets.
  if (coverage.state === 'ztunnel-deny-gaps') {
    const title = {
      none: 'ztunnel enforces none of this DENY policy',
      all: 'This DENY policy blocks all traffic, at ztunnel too',
      broader: 'ztunnel may block more than this DENY policy says',
      mixed: 'ztunnel may let parts of this DENY policy through and block more elsewhere',
      partial: 'ztunnel may let parts of this DENY policy through',
    }[coverage.effect];
    if (coverage.effect === 'all') {
      return (
        <ConfigWarning severity="info" title={title}>
          <Typography variant="body2">
            {because} <Mono>{rules(coverage.matchAll ?? [])}</Mono>{' '}
            {verb(coverage.matchAll ?? [], 'has', 'have')} no <Mono>to</Mono>, <Mono>from</Mono> or{' '}
            <Mono>when</Mono>, so it matches every request, as written and at ztunnel alike. The L7
            attributes ztunnel drops from the other rules change nothing: the policy blocks all
            traffic to the selected workloads either way.{meshNote}
          </Typography>
          {basis}
        </ConfigWarning>
      );
    }
    return (
      <ConfigWarning severity="error" title={title}>
        <Typography variant="body2" sx={{ mb: 1 }}>
          {because} From a DENY policy it drops these L7 attributes:
        </Typography>
        {requirementList}
        <Typography variant="body2" sx={{ mt: 1 }}>
          {coverage.effect === 'none' &&
            'No rule keeps anything ztunnel can match, so this policy blocks no traffic.'}
          {coverage.effect !== 'none' &&
            'Rules, and the entries within a rule, are combined with OR, so what one of them loses or gains may already be covered by another. What changes, rule by rule: '}
          {coverage.broader.length > 0 &&
            `${rules(coverage.broader)} ${verb(
              coverage.broader,
              'still matches',
              'still match'
            )} on ${verb(coverage.broader, 'its', 'their')} L4 part alone, so ${verb(
              coverage.broader,
              'it blocks',
              'they block'
            )} that traffic whatever the L7 conditions say. `}
          {coverage.dropped.length > 0 &&
            `${rules(coverage.dropped)} ${verb(
              coverage.dropped,
              'loses its entries',
              'lose their entries'
            )} that have only L7 attributes. Those entries block nothing now; what only they matched is still blocked where another entry, cut down to its L4 part, covers it. `}
          {coverage.effect !== 'none' &&
            coverage.skipped.length > 0 &&
            `${rules(coverage.skipped)} ${verb(
              coverage.skipped,
              'keeps',
              'keep'
            )} no L4 part and ${verb(coverage.skipped, 'blocks', 'block')} nothing.`}
          {meshNote}
        </Typography>
        {basis}
        {fix}
      </ConfigWarning>
    );
  }

  // An ALLOW rule with L7 attributes never matches at ztunnel. The policy
  // fails closed, but only as far as it goes: another ALLOW policy on the same
  // workloads may still allow the traffic.
  return (
    <ConfigWarning
      severity="error"
      title={
        coverage.allRules
          ? 'No rule of this ALLOW policy can match at ztunnel'
          : 'ztunnel drops the L7 rules of this ALLOW policy'
      }
    >
      <Typography variant="body2" sx={{ mb: 1 }}>
        {because} In an ALLOW policy a rule with any of the attributes listed below never matches
        there
        {coverage.allRules
          ? ". No rule here can still match at ztunnel, so this policy allows nothing there. Once an ALLOW policy applies to a workload, traffic no ALLOW rule matches is denied, so the selected workloads' traffic is denied unless another ALLOW policy for them allows it."
          : ', so the traffic only those rules would allow is denied unless another ALLOW policy allows it; the other rules still apply.'}
      </Typography>
      {requirementList}
      {meshNote && (
        <Typography variant="body2" sx={{ mt: 1 }}>
          {meshNote.trim()}
        </Typography>
      )}
      {basis}
      {fix}
    </ConfigWarning>
  );
}

/**
 * The verdict reads the namespace's labels, but each pod can pick its own data
 * plane: opt out of injection, or join or leave ambient with its own label.
 */
const namespaceBasis =
  'This is judged from the namespace labels. A pod that opts out of sidecar injection, or joins or leaves ambient mode with its own istio.io/dataplane-mode label, is enforced differently.';

function RulesSection({ rules, action }: { rules?: AuthorizationRule[]; action: string }) {
  if (!rules || rules.length === 0) {
    return (
      <SectionBox title="Rules">
        <Typography variant="body2">
          {action === 'ALLOW'
            ? 'No rules. An ALLOW policy with no rules denies all traffic to the selected workloads.'
            : action === 'DENY'
            ? 'No rules. A DENY policy with no rules matches nothing.'
            : 'No rules.'}
        </Typography>
      </SectionBox>
    );
  }

  return <RulesTable rules={rules} />;
}

/**
 * The rules table, with a filter box.
 *
 * A gateway ext-authz policy routinely lists fifty or more paths across several
 * rules, and the question people actually arrive with is "is /order/* covered
 * here, and by which rule". Scrolling chips cannot answer that, so the filter
 * narrows both which rules are shown and which entries inside them.
 */
function RulesTable({ rules }: { rules: AuthorizationRule[] }) {
  const [filter, setFilter] = useState('');
  const trimmed = filter.trim();
  const visible = trimmed ? rules.filter(r => ruleMatches(r, trimmed)) : rules;

  // Keep the original rule numbers: rule 3 stays "3" when 0-2 are filtered out.
  const numbered = visible.map(rule => ({ rule, index: rules.indexOf(rule) }));

  return (
    <SectionBox title={`Rules (${rules.length})`}>
      <Typography variant="body2" color="text.secondary" sx={{ mb: 1 }}>
        A request matches a rule when <b>all</b> of its from / to / when blocks match. The policy
        applies when <b>any</b> rule matches.
      </Typography>

      <Box sx={{ display: 'flex', alignItems: 'center', gap: 2, mb: 1.5, flexWrap: 'wrap' }}>
        <TextField
          size="small"
          value={filter}
          onChange={e => setFilter(e.target.value)}
          placeholder="Filter by path, method, host, principal…"
          aria-label="Filter rules"
          sx={{ minWidth: '22rem' }}
          InputProps={{
            startAdornment: (
              <InputAdornment position="start">
                <Icon icon="mdi:magnify" width={18} />
              </InputAdornment>
            ),
            endAdornment: trimmed ? (
              <InputAdornment position="end">
                <IconButton size="small" onClick={() => setFilter('')} aria-label="Clear filter">
                  <Icon icon="mdi:close" width={16} />
                </IconButton>
              </InputAdornment>
            ) : null,
          }}
        />
        {trimmed && (
          <Typography variant="body2" color="text.secondary">
            {visible.length} of {rules.length} rules match <Mono>{trimmed}</Mono>
          </Typography>
        )}
      </Box>

      <SpecTable
        items={numbered}
        emptyText={`No rule mentions "${trimmed}".`}
        columns={[
          { label: '#', render: ({ index }) => <Mono>{index}</Mono>, width: '3rem' },
          {
            label: 'From (source)',
            render: ({ rule }) => <RuleSourceCell rule={rule} filter={trimmed} />,
          },
          {
            label: 'To (operation)',
            render: ({ rule }) => <RuleOperationCell rule={rule} filter={trimmed} />,
          },
          {
            label: 'When (conditions)',
            render: ({ rule }) => <RuleConditionCell rule={rule} filter={trimmed} />,
          },
        ]}
      />
    </SectionBox>
  );
}

/* ------------------------------ PeerAuthentication ------------------------------ */

export function peerAuthenticationHeaderInfo(pa: PeerAuthentication, root: MeshRoot): Row[] {
  return [
    {
      name: 'mTLS mode',
      value: (
        <EnumChip
          value={pa.mtlsMode}
          good={['STRICT']}
          bad={['DISABLE']}
          neutral={['UNSET', 'PERMISSIVE']}
        />
      ),
      hideIfEmpty: false,
    },
    {
      name: 'Scope',
      value:
        root.state === 'loading'
          ? 'Checking the mesh root namespace…'
          : peerAuthenticationScope(pa, knownRoot(root)),
      hideIfEmpty: false,
    },
  ];
}

export function peerAuthenticationSections(pa: PeerAuthentication): ReactNode[] {
  const overrides = pa.portOverrides;
  return [
    <PeerAuthModeNotices key="mode" policy={pa} />,
    overrides.length ? (
      <SectionBox key="ports" title="Port-level overrides">
        <SpecTable
          items={overrides}
          columns={[
            { label: 'Port', render: o => <Mono>{o.port}</Mono> },
            {
              label: 'Mode',
              render: o => <EnumChip value={o.mode} good={['STRICT']} bad={['DISABLE']} />,
            },
          ]}
        />
      </SectionBox>
    ) : null,
  ];
}

/** Under "Applies to": a newer duplicate is configured with a scope but not used. */
export function peerAuthenticationAppliesToNote(pa: PeerAuthentication): ReactNode {
  return <PeerAuthAppliesNote policy={pa} />;
}

/**
 * Istio keeps the oldest namespace-wide (or mesh-wide) PeerAuthentication.
 * The siblings are read from this policy's own cluster.
 */
function usePeerAuthPrecedence(policy: PeerAuthentication) {
  const { query, list } = useCoveredList(PeerAuthentication, {
    namespace: policy.metadata.namespace,
    ...(policy.cluster ? { cluster: policy.cluster } : {}),
  });
  return {
    ...peerAuthPrecedence(policy, { items: query.items, state: list.state }),
    siblingsUnread: siblingsUnreadWhy(limitedOnlyBySettings(list)),
  };
}

function PeerAuthAppliesNote({ policy }: { policy: PeerAuthentication }) {
  const precedence = usePeerAuthPrecedence(policy);
  if (precedence.state === 'ignored') {
    return (
      <Typography variant="body2" color="warning.main" sx={{ mt: 0.5 }}>
        Not in effect: Istio uses the older {precedence.oldest.metadata.name} instead.
      </Typography>
    );
  }
  if (precedence.state === 'unconfirmed') {
    return (
      <Typography variant="body2" color="text.secondary" sx={{ mt: 0.5 }}>
        Whether Istio uses this policy is unconfirmed: {precedence.siblingsUnread}.
      </Typography>
    );
  }
  return null;
}

/**
 * What the mode means, said only for a policy Istio uses. A newer duplicate is
 * shown as configured but not in effect, and while the duplicates cannot be
 * read the mode is described conditionally.
 */
function PeerAuthModeNotices({ policy }: { policy: PeerAuthentication }) {
  const precedence = usePeerAuthPrecedence(policy);
  const scope = appliesToScope({
    kind: 'PeerAuthentication',
    namespace: policy.metadata.namespace ?? '',
    attachment: policy.attachmentKind,
    labels: policy.selectorLabels,
    root: meshRoot(useMeshConfig(policy.cluster)),
  });
  if (precedence.state === 'loading' || scope.type === 'pending') return null;
  // istiod drops a selector on a PeerAuthentication in the root namespace.
  if (scope.type === 'ignored') {
    return (
      <ConfigWarning severity="warning" title="Not in effect: selector in the mesh root namespace">
        Istio ignores a PeerAuthentication with a workload selector in the mesh root namespace, so
        its mode ({policy.mtlsMode}) and port overrides do not apply anywhere.
      </ConfigWarning>
    );
  }
  if (precedence.state === 'ignored') {
    return (
      <ConfigWarning severity="warning" title="Not in effect: Istio uses an older policy">
        Istio uses {precedence.oldest.metadata.name}, created earlier in this namespace, and ignores
        this one. Its mode ({policy.mtlsMode}) and port overrides do not apply.
      </ConfigWarning>
    );
  }
  const conditional = precedence.state === 'unconfirmed';
  const prefix = conditional ? 'If this policy is in effect, workloads' : 'Workloads';
  return (
    <>
      {precedence.state === 'in-effect' && precedence.ignored.length > 0 && (
        <ConfigWarning severity="info" title="Newer duplicates are ignored">
          Istio uses this policy and ignores the newer{' '}
          {precedence.ignored.map(p => p.metadata.name).join(', ')}.
        </ConfigWarning>
      )}
      {conditional && (
        <ConfigWarning severity="info" title="Precedence unconfirmed">
          Whether Istio uses this one is not known: {precedence.siblingsUnread}.
        </ConfigWarning>
      )}
      {policy.mtlsMode === 'PERMISSIVE' && (
        <ConfigWarning severity="info" title="PERMISSIVE accepts plaintext">
          {prefix} in scope accept both mTLS and plaintext traffic. This is the migration setting;
          switch to STRICT once all clients are in the mesh.
        </ConfigWarning>
      )}
      {policy.mtlsMode === 'DISABLE' && (
        <ConfigWarning severity="warning" title="mTLS is disabled">
          {conditional ? 'If this policy is in effect, traffic' : 'Traffic'} to workloads in scope
          is not encrypted or authenticated by the mesh.
        </ConfigWarning>
      )}
    </>
  );
}

/* ------------------------------ RequestAuthentication ------------------------------ */

export function requestAuthenticationHeaderInfo(ra: RequestAuthentication): Row[] {
  return [
    { name: 'JWT rules', value: String(ra.spec.jwtRules?.length ?? 0), hideIfEmpty: false },
    { name: 'Issuers', value: <ChipList items={ra.issuers} />, hideIfEmpty: false },
  ];
}

export function requestAuthenticationSections(ra: RequestAuthentication): ReactNode[] {
  return [
    <ConfigWarning
      key="note"
      severity="info"
      title="RequestAuthentication does not enforce anything on its own"
    >
      It validates tokens when present. Pair it with an AuthorizationPolicy requiring{' '}
      <Mono>requestPrincipals</Mono> to actually reject unauthenticated requests.
    </ConfigWarning>,
    <SectionBox key="jwt" title={`JWT rules (${ra.spec.jwtRules?.length ?? 0})`}>
      <SpecTable
        items={ra.spec.jwtRules}
        columns={[
          { label: 'Issuer', render: r => <Mono>{r.issuer}</Mono> },
          { label: 'Audiences', render: r => <ChipList items={r.audiences} /> },
          {
            label: 'JWKS',
            render: r => {
              const { source, notes } = jwksSource(r);
              return (
                <>
                  <Mono>{source}</Mono>
                  {notes.map(note => (
                    <Typography
                      key={note}
                      variant="caption"
                      color="text.secondary"
                      sx={{ display: 'block' }}
                    >
                      {note}
                    </Typography>
                  ))}
                </>
              );
            },
          },
          {
            label: 'Token from',
            render: r => <ChipList items={tokenLocations(r)} emptyText={DEFAULT_TOKEN_LOCATIONS} />,
          },
          {
            label: 'Passed upstream',
            render: r => <ChipList items={upstreamOutputs(r)} emptyText={NO_UPSTREAM_OUTPUT} />,
          },
          {
            label: 'Space-delimited claims',
            render: r => <ChipList items={spaceDelimitedClaims(r)} />,
          },
        ]}
      />
    </SectionBox>,
  ];
}

/** Shared by the list views: a compact selector/targetRef description. */
export function AttachmentCell({
  spec,
  namespace,
  cluster,
}: {
  spec: AuthorizationPolicySpec;
  namespace?: string;
  /** The policy's cluster, whose mesh root decides whether it is mesh-wide. */
  cluster?: string;
}) {
  const scope = appliesToScope({
    kind: 'AuthorizationPolicy',
    namespace: namespace ?? '',
    attachment: attachmentKind(spec, spec.selector?.matchLabels),
    labels: spec.selector?.matchLabels,
    root: meshRoot(useMeshConfig(cluster)),
  });
  const note = (text: string) => (
    <Typography variant="caption" color="text.secondary">
      {text}
    </Typography>
  );
  const labels = (l: Record<string, string> | undefined) => (
    <TextList items={Object.entries(l ?? {}).map(([k, v]) => `${k}=${v}`)} />
  );
  switch (scope.type) {
    case 'targetRef':
      return (
        <TextList items={normaliseTargetRefs(spec).map(r => `${r.kind ?? '?'}/${r.name ?? '?'}`)} />
      );
    case 'pending':
      return (
        <Typography variant="body2" color="text.disabled">
          …
        </Typography>
      );
    case 'selector':
      return (
        <Box>
          {labels(scope.labels)}
          {scope.rootUnconfirmed && note('scope unconfirmed')}
        </Box>
      );
    case 'mesh-selector':
      return (
        <Box>
          {labels(scope.labels)}
          {note('in every namespace')}
        </Box>
      );
    case 'mesh':
      return (
        <Typography variant="body2" color="text.secondary">
          mesh-wide
        </Typography>
      );
    default:
      return (
        <Box>
          <Typography variant="body2" color="text.secondary">
            all of {namespace}
          </Typography>
          {scope.type === 'namespace' && scope.rootUnconfirmed && note('scope unconfirmed')}
        </Box>
      );
  }
}

export { Link };
