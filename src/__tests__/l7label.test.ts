import { describe, expect, it } from 'vitest';
import { l7Requirements } from '../lib/analyze';
import { L7Coverage, L7Inputs, resolveL7Coverage } from '../lib/l7decision';
import { ambientPodsNote, enforcementLabel, sidecarSummary } from '../lib/l7label';
import { unreadable, withDefaultTag } from './injectorFixtures';

const L7 = ['rules[0].to[0].operation.paths'];

describe('enforcementLabel', () => {
  it.each<[L7Coverage, string, string]>([
    [{ state: 'l4', requirements: [] }, 'L4 — no L7 attributes', 'default'],
    [{ state: 'dry-run', requirements: L7 }, 'dry run annotation set', 'default'],
    [{ state: 'sidecar', requirements: L7 }, 'L7 — enforced by sidecars', 'info'],
    [{ state: 'sidecar', requirements: [] }, 'L4 — enforced by sidecars', 'info'],
    [
      { state: 'covered', requirements: L7, via: ['w'], through: 'waypoint' },
      'L7 — attached to waypoint',
      'success',
    ],
    [
      { state: 'dangling', requirements: L7, missing: ['x'], targetKind: 'Service' },
      'L7 — target not found',
      'error',
    ],
    [
      { state: 'ztunnel-denies', requirements: L7, reason: '', allRules: true },
      'L7 — matches nothing at ztunnel',
      'error',
    ],
    [
      { state: 'ztunnel-denies', requirements: L7, reason: '', allRules: false },
      'L7 — ztunnel drops some rules',
      'error',
    ],
    [
      { state: 'unenforced', requirements: L7, services: ['orders'] },
      'L7 — not enforced',
      'warning',
    ],
    [{ state: 'unknown', requirements: L7, reason: '' }, 'L7 — cannot determine', 'default'],
    [
      { state: 'ztunnel-unsupported', requirements: [], reason: '', action: 'CUSTOM' },
      'CUSTOM — not enforced by ztunnel',
      'error',
    ],
  ])('labels %j as "%s"', (coverage, label, color) => {
    expect(enforcementLabel(coverage)).toEqual({ label, color });
  });

  // Only `none` and `all` are certain about traffic; the rest say "may",
  // since another rule of the policy may already cover the change.
  it.each([
    ['none', 'L7 — ztunnel blocks nothing', 'error'],
    ['all', 'L7 — blocks all, at ztunnel too', 'info'],
    ['broader', 'L7 — ztunnel may block more than written', 'error'],
    ['partial', 'L7 — ztunnel may miss parts', 'error'],
    ['mixed', 'L7 — ztunnel may miss parts, block more', 'error'],
  ] as const)('labels a DENY with effect %s', (effect, label, color) => {
    expect(
      enforcementLabel({
        state: 'ztunnel-deny-gaps',
        requirements: L7,
        reason: '',
        effect,
        broader: [],
        dropped: [],
        skipped: [],
      })
    ).toEqual({ label, color });
  });

  // The detail says pods without a sidecar use ztunnel; the chip says so too.
  // Only labels were read, so whether such a pod exists is not known.
  it('shows that some pods may be in ambient when the namespace has both labels', () => {
    expect(enforcementLabel({ state: 'sidecar', requirements: L7, ambientPods: true })).toEqual({
      label: 'L7 — sidecars, pods may be ambient',
      color: 'warning',
    });
  });

  it('says ambient is unconfirmed when ztunnel could not be read', () => {
    expect(
      enforcementLabel({
        state: 'sidecar',
        requirements: L7,
        ambientPods: true,
        ambientUnconfirmed: true,
      })
    ).toEqual({ label: 'L7 — sidecars, ambient unconfirmed', color: 'warning' });
  });

  it('puts an unverified injector ahead of ambient pods', () => {
    expect(
      enforcementLabel({
        state: 'sidecar',
        requirements: L7,
        ambientPods: true,
        injectorUnverified: true,
      }).label
    ).toBe('L7 — sidecars, not verified');
  });

  // The detail below the chip already said "not verified"; the chip, which is
  // what a list or header shows, has to say it too.
  it('does not call sidecars enforcing when the injectors could not be read', () => {
    expect(
      enforcementLabel({ state: 'sidecar', requirements: L7, injectorUnverified: true })
    ).toEqual({ label: 'L7 — sidecars, not verified', color: 'default' });
  });
});

describe('from the cluster state to the chip', () => {
  const rules = [{ to: [{ operation: { paths: ['/admin'] } }] }];
  const policy = {
    metadata: { namespace: 'legacy' },
    l7Requirements: l7Requirements(rules),
    targetRefs: [],
    attachmentKind: 'selector' as const,
    spec: { action: 'DENY', rules },
  };
  const inputs = (injectors: L7Inputs['injectors']): L7Inputs => ({
    ambientEnabled: true,
    loading: false,
    waypoints: [],
    gateways: [],
    namespaces: [{ metadata: { name: 'legacy', labels: { 'istio-injection': 'enabled' } } }],
    services: [],
    rootNamespace: 'istio-system',
    injectors,
  });

  it('says enforced by sidecars once an injector is confirmed', () => {
    expect(enforcementLabel(resolveL7Coverage(policy, inputs(withDefaultTag))).label).toBe(
      'L7 — enforced by sidecars'
    );
  });

  it('says not verified when the injector webhooks could not be read', () => {
    expect(enforcementLabel(resolveL7Coverage(policy, inputs(unreadable))).label).toBe(
      'L7 — sidecars, not verified'
    );
  });
});

describe('sidecarSummary', () => {
  // It used to assert enforcement first and add the caveat after it.
  it('opens with the doubt when the injectors could not be read', () => {
    expect(
      sidecarSummary({ state: 'sidecar', requirements: L7, injectorUnverified: true })
    ).toMatch(/^Sidecar enforcement could not be verified/);
  });

  // A root-namespace policy reaches every namespace; the root's own labels,
  // usually none, are not what puts sidecars in front of the workloads.
  it('describes a root-namespace policy as mesh-wide', () => {
    const text = sidecarSummary({ state: 'sidecar', requirements: L7, scope: 'mesh' });
    expect(text).toMatch(/across the mesh/);
    expect(text).not.toMatch(/this namespace injects/);
  });

  it('states enforcement when an injector is confirmed', () => {
    expect(sidecarSummary({ state: 'sidecar', requirements: L7 })).toMatch(
      /^Enforced by the sidecar proxies/
    );
  });
});

// Pods without a sidecar are in ambient; what ztunnel makes of the policy
// depends on its action, so the note may not say the same for all of them.
describe('ambientPodsNote', () => {
  it.each([
    ['ALLOW', /traffic such rules would allow is denied/],
    [undefined, /traffic such rules would allow is denied/],
    ['DENY', /can block nothing, or more than written/],
    ['CUSTOM', /does not apply at all: istiod does not hand CUSTOM policies/],
    ['AUDIT', /does not apply at all: istiod does not hand AUDIT policies/],
  ])('describes %s', (action, text) => {
    expect(ambientPodsNote(action)).toMatch(text);
  });

  // Another ALLOW policy may still allow it, so denial is not a certainty.
  it('qualifies the ALLOW denial by other rules and policies', () => {
    expect(ambientPodsNote('ALLOW')).toMatch(/unless another rule or ALLOW policy allows it/);
  });

  it('opens with the doubt when ztunnel could not be confirmed', () => {
    expect(ambientPodsNote('DENY', true)).toMatch(
      /whether ztunnel runs could not be confirmed. If it does/
    );
  });
});
