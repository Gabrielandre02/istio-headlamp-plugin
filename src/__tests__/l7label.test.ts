import { describe, expect, it } from 'vitest';
import { l7Requirements } from '../lib/analyze';
import { injectorsWithBackends, namespaceInjectors } from '../lib/injectionParse';
import { L7Coverage, L7Inputs, resolveL7Coverage } from '../lib/l7decision';
import { ambientPodsNote, enforcementLabel, sidecarSummary } from '../lib/l7label';
import {
  answered,
  istiodDeployment,
  istiodService,
  revisionWebhooks,
  unreadable,
  withBackends,
  withDefaultTag,
  withStoppedRevision,
} from './injectorFixtures';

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

  // No pod here has a sidecar to enforce it, and the ones that do get no
  // configuration from an istiod scaled to zero.
  it('does not call sidecars enforcing when the injector’s istiod is scaled to zero', () => {
    const stopped: L7Inputs = {
      ...inputs(withStoppedRevision),
      namespaces: [{ metadata: { name: 'legacy', labels: { 'istio.io/rev': '1-29' } } }],
    };
    const coverage = resolveL7Coverage(policy, stopped);
    expect(coverage).toMatchObject({ state: 'sidecar', injectorStopped: true });
    expect(enforcementLabel(coverage)).toEqual({
      label: 'L7 — sidecars, injector stopped',
      color: 'warning',
    });
  });

  // The namespace's reason already says the check failed; the chip agrees.
  it('does not call sidecars enforcing when whether the injector’s istiod runs is unreadable', () => {
    const refused: L7Inputs = {
      ...inputs({
        loading: false,
        injectors: injectorsWithBackends(
          namespaceInjectors([{ jsonData: revisionWebhooks('1-29') }]),
          answered([istiodService('1-29')]),
          answered([istiodDeployment('1-29', 0)]),
          answered([], [{ namespace: 'istio-system' }])
        ),
      }),
      namespaces: [{ metadata: { name: 'legacy', labels: { 'istio.io/rev': '1-29' } } }],
    };
    const coverage = resolveL7Coverage(policy, refused);
    expect(coverage).toMatchObject({ state: 'sidecar', injectorUnchecked: true });
    expect(enforcementLabel(coverage)).toEqual({
      label: 'L7 — sidecars, injector unconfirmed',
      color: 'default',
    });
  });

  // The check could still turn the verdict into a warning: no firm answer yet.
  it('waits while whether the injector’s istiod runs is still being checked', () => {
    const pending: L7Inputs = {
      ...inputs({
        loading: false,
        injectors: withBackends(
          namespaceInjectors([{ jsonData: revisionWebhooks('1-29') }]),
          null,
          null
        ),
      }),
      namespaces: [{ metadata: { name: 'legacy', labels: { 'istio.io/rev': '1-29' } } }],
    };
    expect(resolveL7Coverage(policy, pending)).toMatchObject({
      state: 'unknown',
      reason: 'still reading the mesh state',
    });
  });

  // A running injector takes the Pods the stopped one's objectSelector leaves.
  it('says which new pods the stopped injector rejects', () => {
    const split: L7Inputs = {
      ...inputs({
        loading: false,
        injectors: withBackends(
          namespaceInjectors([
            {
              jsonData: revisionWebhooks('1-29', {
                objectSelector: { matchLabels: { team: 'payments' } },
              }),
            },
            {
              jsonData: revisionWebhooks('1-30', {
                selects: '1-29',
                objectSelector: { matchLabels: { team: 'web' } },
              }),
            },
          ]),
          [istiodService('1-29'), istiodService('1-30')],
          [istiodDeployment('1-29', 0), istiodDeployment('1-30', 1)]
        ),
      }),
      namespaces: [{ metadata: { name: 'legacy', labels: { 'istio.io/rev': '1-29' } } }],
    };
    const coverage = resolveL7Coverage(policy, split);
    expect(coverage).toMatchObject({
      state: 'sidecar',
      injectorStopped: true,
      injectorEffect: 'new pods matching its object selector (team=payments) are rejected',
    });
    expect(sidecarSummary(coverage as Extract<L7Coverage, { state: 'sidecar' }>)).toContain(
      'so new pods matching its object selector (team=payments) are rejected, and the sidecars connected to that istiod'
    );
  });
});

describe('sidecarSummary', () => {
  it('opens with the doubt when the injector’s istiod is scaled to zero', () => {
    expect(sidecarSummary({ state: 'sidecar', requirements: L7, injectorStopped: true })).toMatch(
      /^Sidecar enforcement is not confirmed: a sidecar injector .* scaled to zero/
    );
  });

  it('opens with the doubt when whether the injector’s istiod runs is unreadable', () => {
    expect(sidecarSummary({ state: 'sidecar', requirements: L7, injectorUnchecked: true })).toMatch(
      /^Sidecar enforcement is not confirmed: a sidecar injector selects/
    );
  });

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
