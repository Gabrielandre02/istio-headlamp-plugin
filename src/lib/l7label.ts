import { L7Coverage } from './l7decision';

/**
 * The "Enforcement layer" chip for an AuthorizationPolicy, as plain data.
 * Pure: no React or Headlamp imports, so every state's wording can be tested
 * and any page showing the verdict uses the same words.
 */
export interface EnforcementLabel {
  label: string;
  color: 'default' | 'info' | 'success' | 'warning' | 'error';
}

export function enforcementLabel(coverage: L7Coverage): EnforcementLabel {
  const layer = coverage.requirements.length ? 'L7' : 'L4';
  switch (coverage.state) {
    case 'dry-run':
      return { label: 'dry run annotation set', color: 'default' };
    case 'l4':
      return { label: 'L4 — no L7 attributes', color: 'default' };
    case 'sidecar':
      // Judged from the labels alone when the injector webhooks could not be
      // read: say so on the chip too, not only in the detail below it. That
      // comes first, since an unconfirmed injector leaves everything else open.
      if (coverage.injectorUnverified) {
        return { label: `${layer} — sidecars, not verified`, color: 'default' };
      }
      // No running istiod sends the sidecars this policy, and new pods get
      // none; existing sidecars may hold it from before, which is not known.
      if (coverage.injectorStopped) {
        return { label: `${layer} — sidecars, injector stopped`, color: 'warning' };
      }
      // The injector may be one that stopped: as unconfirmed as the above.
      if (coverage.injectorUnchecked) {
        return { label: `${layer} — sidecars, injector unconfirmed`, color: 'default' };
      }
      // With the ambient label as well, pods without a sidecar use ztunnel.
      // Only labels were read, so whether such a pod exists is not known.
      if (coverage.ambientPods) {
        return coverage.ambientUnconfirmed
          ? { label: `${layer} — sidecars, ambient unconfirmed`, color: 'warning' }
          : { label: `${layer} — sidecars, pods may be ambient`, color: 'warning' };
      }
      return { label: `${layer} — enforced by sidecars`, color: 'info' };
    case 'covered':
      return { label: `${layer} — attached to ${coverage.through}`, color: 'success' };
    case 'selected':
      if (!coverage.envoyPods && !coverage.ambientPods) {
        return { label: `${layer} — no matching pod enforces it`, color: 'warning' };
      }
      // Only ambient Pods enforce it; the others are outside or skipped.
      if (!coverage.envoyPods && coverage.ambientCoverage) {
        return enforcementLabel(coverage.ambientCoverage);
      }
      return coverage.ambientPods
        ? { label: `${layer} — mixed Envoy and ambient pods`, color: 'warning' }
        : { label: `${layer} — matching pods use Envoy`, color: 'info' };
    case 'dangling':
      return { label: `${layer} — target not found`, color: 'error' };
    // Says what this policy does, not what the traffic gets: another ALLOW
    // policy on the same workloads may still allow it.
    case 'ztunnel-denies':
      return {
        label: coverage.allRules
          ? 'L7 — matches nothing at ztunnel'
          : 'L7 — ztunnel drops some rules',
        color: 'error',
      };
    // `none` and `all` are certain; the rest describe rules that change, which
    // the policy's other rules may already cover.
    case 'ztunnel-deny-gaps':
      return {
        label: {
          none: 'L7 — ztunnel blocks nothing',
          all: 'L7 — blocks all, at ztunnel too',
          broader: 'L7 — ztunnel may block more than written',
          partial: 'L7 — ztunnel may miss parts',
          mixed: 'L7 — ztunnel may miss parts, block more',
        }[coverage.effect],
        color: coverage.effect === 'all' ? 'info' : 'error',
      };
    case 'ztunnel-unsupported':
      return { label: `${coverage.action} — not enforced by ztunnel`, color: 'error' };
    case 'unenforced':
      return { label: `${layer} — not enforced`, color: 'warning' };
    case 'unknown':
      return { label: `${layer} — cannot determine`, color: 'default' };
  }
}

/** The opening of the sidecar detail, worded to agree with the chip. */
export function sidecarSummary(coverage: Extract<L7Coverage, { state: 'sidecar' }>): string {
  if (coverage.scope === 'mesh') {
    return 'Enforced by the sidecar proxies of the matching workloads across the mesh: the policy is in the mesh root namespace, so it applies in every namespace, whatever the root namespace itself is labelled.';
  }
  if (coverage.injectorUnverified) {
    return 'Sidecar enforcement could not be verified: this namespace is labelled for sidecar injection, but the sidecar injector webhooks could not be read to confirm its pods get one.';
  }
  if (coverage.injectorStopped) {
    return `Sidecar enforcement is not confirmed: a sidecar injector that selects this namespace calls an istiod scaled to zero, so ${
      coverage.injectorEffect ?? 'new pods here are rejected or start without a sidecar'
    }, and the sidecars connected to that istiod get no configuration updates. Whether they received this policy before it stopped cannot be told from here.`;
  }
  if (coverage.injectorUnchecked) {
    return 'Sidecar enforcement is not confirmed: a sidecar injector selects this namespace, but whether an istiod runs behind it could not be checked. If none does, new pods here may be rejected or start without a sidecar, and the sidecars connected to that istiod get no configuration updates.';
  }
  return 'Enforced by the sidecar proxies of the selected workloads, which this namespace injects.';
}

/**
 * What happens to the pods without a sidecar in a namespace with both data
 * plane labels: they are in ambient, and ztunnel treats the policy by action.
 * Only labels were read, so it is worded as what applies to such pods, if
 * any, and as conditional when ztunnel itself could not be confirmed.
 */
export function ambientPodsNote(action: string | undefined, unconfirmed?: boolean): string {
  const start = unconfirmed
    ? 'The namespace also carries istio.io/dataplane-mode=ambient, and whether ztunnel runs could not be confirmed. If it does, any pod here without a sidecar, created before injection was on or opted out of it, is in ambient mode, '
    : 'The namespace also carries istio.io/dataplane-mode=ambient. Any pod here without a sidecar, created before injection was on or opted out of it, is in ambient mode, ';
  switch (action ?? 'ALLOW') {
    case 'ALLOW':
      return `${start}where ztunnel never matches a rule with L7 attributes, so the traffic such rules would allow is denied unless another rule or ALLOW policy allows it.`;
    case 'DENY':
      return `${start}where ztunnel drops the L7 attributes, so for them a rule of this policy can block nothing, or more than written.`;
    default:
      return `${start}where this policy does not apply at all: istiod does not hand ${action} policies to ztunnel.`;
  }
}
