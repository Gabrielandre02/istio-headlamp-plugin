import { describe, expect, it } from 'vitest';
import { hostMatchesService, parseHost, serviceFqdn } from '../lib/host';
import { InjectorState, namespaceInjectors } from '../lib/injectionParse';
import {
  istioInfraRole,
  namespaceMeshState,
  namespaceOf,
  podMeshState,
  proxyContainer,
  resolveWaypoint,
  waypointCoverage,
  waypointKey,
  workloadMeshState,
  workloadPods,
} from '../lib/mesh';
import { namespaces, pods, services, waypoints } from './fixtures';
import {
  expr,
  istiodDeployment,
  istiodService,
  istiodSlice,
  revisionWebhooks,
  unreadable,
  withBackends,
  withDefaultTag,
  withoutDefaultTag,
  withStoppedRevision,
} from './injectorFixtures';

const ns = (name: string) => namespaces.find(n => n.metadata.name === name);
const svc = (name: string) => services.find(s => s.metadata.name === name);

/** Fixtures are plain JSON; the mesh helpers only read metadata and jsonData.spec. */
const asObj = (json: any) => ({ metadata: json.metadata, jsonData: json } as any);

describe('namespaceMeshState', () => {
  it('reports ambient for a dataplane-mode=ambient namespace', () => {
    const state = namespaceMeshState(asObj(ns('shop')));
    expect(state.mode).toBe('ambient');
    expect(state.reason).toContain('istio.io/dataplane-mode=ambient');
  });

  it('reports sidecar for an istio-injection=enabled namespace', () => {
    expect(namespaceMeshState(asObj(ns('legacy'))).mode).toBe('sidecar');
  });

  it('reports out-of-mesh for an unlabelled namespace', () => {
    expect(namespaceMeshState(asObj(ns('nomesh'))).mode).toBe('out-of-mesh');
  });

  it('does not treat istio-system itself as enrolled', () => {
    expect(namespaceMeshState(asObj(ns('istio-system'))).mode).toBe('out-of-mesh');
  });

  // The unrevisioned webhook and a `default` revision tag both select
  // istio.io/rev=default, so it is a revision like any other (#30).
  it.each(['default', 'canary', '1-30-1'])('reports sidecar for istio.io/rev=%s', rev => {
    expect(namespaceMeshState(labelled({ 'istio.io/rev': rev }))).toEqual({
      mode: 'sidecar',
      reason: `namespace labelled istio.io/rev=${rev}`,
      revision: rev,
    });
  });

  it('lets istio-injection=disabled win over istio.io/rev', () => {
    const state = namespaceMeshState(
      labelled({ 'istio.io/rev': 'default', 'istio-injection': 'disabled' })
    );
    expect(state.mode).toBe('out-of-mesh');
  });

  it('names istio-injection=enabled as the reason when both labels are set', () => {
    const state = namespaceMeshState(
      labelled({ 'istio.io/rev': 'default', 'istio-injection': 'enabled' })
    );
    expect(state).toMatchObject({ mode: 'sidecar', revision: 'default' });
    expect(state.reason).toContain('istio-injection=enabled');
  });

  // Injection ignores the ambient label and istio-cni leaves pods with a
  // sidecar out of ambient, so new pods get a sidecar (#37).
  it('reads a namespace with both data plane labels as sidecar while injection applies', () => {
    const state = namespaceMeshState(
      labelled({ 'istio.io/rev': 'default', 'istio.io/dataplane-mode': 'ambient' })
    );
    expect(state).toMatchObject({ mode: 'sidecar', revision: 'default' });
    expect(state.reason).toContain('istio.io/dataplane-mode=ambient is ignored');
  });

  it('flags a pod without a proxy in an istio.io/rev=default namespace as needing a restart', () => {
    const plain = asObj({ metadata: { name: 'app', namespace: 'apps' }, spec: { containers: [] } });
    const state = podMeshState(plain, labelled({ 'istio.io/rev': 'default' }));
    expect(state.mode).toBe('out-of-mesh');
    expect(state.reason).toContain('restart required');
  });
});

function labelled(labels: Record<string, string>) {
  return asObj({ metadata: { name: 'apps', labels } });
}

const plainPod = () =>
  asObj({ metadata: { name: 'app', namespace: 'apps' }, spec: { containers: [] } });

// The labels only ask for injection; whether it happens is up to the injector
// webhooks, read here from a kind cluster with and without the default tag.
describe('namespaceMeshState with the injector webhooks', () => {
  const revDefault = labelled({ 'istio.io/rev': 'default' });

  it('reports sidecar when an injector selects the namespace', () => {
    expect(namespaceMeshState(revDefault, withDefaultTag)).toEqual({
      mode: 'sidecar',
      reason: 'namespace labelled istio.io/rev=default',
      revision: 'default',
    });
    expect(
      namespaceMeshState(labelled({ 'istio-injection': 'enabled' }), withDefaultTag).mode
    ).toBe('sidecar');
  });

  // The injector of a revision scaled to zero has nothing behind it (#64).
  it('reports a namespace whose injector istiod is scaled to zero', () => {
    expect(namespaceMeshState(labelled({ 'istio.io/rev': '1-29' }), withStoppedRevision)).toEqual({
      mode: 'sidecar',
      reason:
        'namespace labelled istio.io/rev=1-29, but a sidecar injector that selects it calls istio-system/istiod-1-29, which is scaled to zero, so new pods are rejected unless labelled sidecar.istio.io/inject=false',
      revision: '1-29',
      injectorStopped: ['istio-system/istiod-1-29'],
      injectorEffect: 'new pods are rejected unless labelled sidecar.istio.io/inject=false',
      injectorStoppedWebhooks: 1,
    });
    expect(
      namespaceMeshState(labelled({ 'istio.io/rev': '1-30' }), withStoppedRevision).injectorStopped
    ).toBeUndefined();
  });

  it('names every stopped istiod behind the injector', () => {
    const second = {
      ...istiodDeployment('1-29', 0),
      metadata: { name: 'istiod-1-29-b', namespace: 'istio-system' },
    };
    const state = namespaceMeshState(labelled({ 'istio.io/rev': '1-29' }), {
      loading: false,
      injectors: withBackends(
        namespaceInjectors([{ jsonData: revisionWebhooks('1-29') }]),
        [istiodService('1-29')],
        [istiodDeployment('1-29', 0), second]
      ),
    });
    expect(state.injectorStopped).toEqual([
      'istio-system/istiod-1-29',
      'istio-system/istiod-1-29-b',
    ]);
    expect(state.reason).toContain(
      'a sidecar injector that selects it calls istio-system/istiod-1-29, istio-system/istiod-1-29-b, which are scaled to zero'
    );
  });

  it('tells a pod without a sidecar that a restart would be rejected', () => {
    const state = podMeshState(
      plainPod(),
      labelled({ 'istio.io/rev': '1-29' }),
      withStoppedRevision
    );
    expect(state.mode).toBe('out-of-mesh');
    expect(state.reason).toContain('a restarted pod would be rejected');
    expect(state.reason).not.toContain('restart required');
  });

  /** `1-29` scaled to zero with no endpoint left, its webhook built with `options`. */
  const stoppedWith = (options: Parameters<typeof revisionWebhooks>[1]): InjectorState => ({
    loading: false,
    injectors: withBackends(
      namespaceInjectors([{ jsonData: revisionWebhooks('1-29', options) }]),
      [istiodService('1-29')],
      [istiodDeployment('1-29', 0)],
      [istiodSlice('1-29')]
    ),
  });
  const payments = stoppedWith({ objectSelector: { matchLabels: { team: 'payments' } } });
  const failsOpen = stoppedWith({ failurePolicy: 'Ignore' });

  // The webhook is called only for Pods its objectSelector matches.
  it('names the Pods a custom objectSelector sends to the stopped webhook', () => {
    const state = namespaceMeshState(labelled({ 'istio.io/rev': '1-29' }), payments);
    expect(state.injectorEffect).toBe(
      'new pods matching its object selector (team=payments) are rejected'
    );
    expect(state.reason).toContain('so new pods matching its object selector (team=payments)');
  });

  it('judges a pod’s restart by the stopped webhook’s objectSelector', () => {
    const ns = labelled({ 'istio.io/rev': '1-29' });
    const web = podMeshState(plainPod(), ns, payments);
    expect(web.reason).toBe(
      "namespace enables injection but this pod has no sidecar, and a restart would not add a sidecar: no sidecar injector's object selector matches this pod's labels"
    );
    const pay = asObj({
      metadata: { name: 'pay', namespace: 'apps', labels: { team: 'payments' } },
      spec: { containers: [] },
    });
    expect(podMeshState(pay, ns, payments).reason).toContain('a restarted pod would be rejected');
  });

  // The webhook is not called for it, so a restart leaves it in ambient.
  it('does not promise a sidecar to a pod no webhook is called for in a dual-labelled namespace', () => {
    const ns = labelled({ 'istio.io/rev': '1-29', 'istio.io/dataplane-mode': 'ambient' });
    const state = podMeshState(plainPod(), ns, payments);
    expect(state.reason).toContain(
      "a restart would not add a sidecar: no sidecar injector's object selector matches this pod's labels"
    );
    expect(state.reason).not.toContain('would inject a sidecar');
  });

  // A Pod any rejecting webhook is called for is rejected.
  it('names every Pod the stopped webhooks reject, the chart’s and a custom selector', () => {
    const both: InjectorState = {
      loading: false,
      injectors: withBackends(
        namespaceInjectors([
          { jsonData: revisionWebhooks('1-29') },
          {
            jsonData: revisionWebhooks('1-29', {
              name: 'payments-injector',
              objectSelector: { matchLabels: { team: 'payments' } },
            }),
          },
        ]),
        [istiodService('1-29')],
        [istiodDeployment('1-29', 0)]
      ),
    };
    expect(namespaceMeshState(labelled({ 'istio.io/rev': '1-29' }), both).injectorEffect).toBe(
      'new pods are rejected unless labelled sidecar.istio.io/inject=false and not matching team=payments'
    );
    const two: InjectorState = {
      loading: false,
      injectors: withBackends(
        namespaceInjectors([
          {
            jsonData: revisionWebhooks('1-29', {
              objectSelector: { matchLabels: { team: 'payments' } },
            }),
          },
          {
            jsonData: revisionWebhooks('1-29', {
              name: 'web-injector',
              objectSelector: { matchLabels: { team: 'web' } },
            }),
          },
        ]),
        [istiodService('1-29')],
        [istiodDeployment('1-29', 0)]
      ),
    };
    expect(namespaceMeshState(labelled({ 'istio.io/rev': '1-29' }), two)).toMatchObject({
      injectorEffect:
        'new pods matching any of their object selectors (team=payments; team=web) are rejected',
      injectorStoppedWebhooks: 2,
    });
    expect(namespaceMeshState(labelled({ 'istio.io/rev': '1-29' }), two).reason).toContain(
      'but sidecar injectors that select it call istio-system/istiod-1-29, which is scaled to zero'
    );
    const exists = stoppedWith({ objectSelector: { matchExpressions: [expr('all', 'Exists')] } });
    expect(namespaceMeshState(labelled({ 'istio.io/rev': '1-29' }), exists).injectorEffect).toBe(
      'new pods matching its object selector (all) are rejected'
    );
  });

  // The API server reads only labels; istiod, which reads the annotation, is down.
  it('tells a pod that opts out by annotation only that a restart is still rejected', () => {
    const annotated = asObj({
      metadata: {
        name: 'app',
        namespace: 'apps',
        annotations: { 'sidecar.istio.io/inject': 'false' },
      },
      spec: { containers: [] },
    });
    const ns = labelled({ 'istio.io/rev': '1-29' });
    expect(podMeshState(annotated, ns, withStoppedRevision).reason).toBe(
      "injection disabled on the pod (sidecar.istio.io/inject=false), but a restarted pod would be rejected while a sidecar injector's istiod is scaled to zero"
    );
    const labelledOut = asObj({
      metadata: { name: 'app', namespace: 'apps', labels: { 'sidecar.istio.io/inject': 'false' } },
      spec: { containers: [] },
    });
    expect(podMeshState(labelledOut, ns, withStoppedRevision).reason).toBe(
      'injection disabled on the pod (sidecar.istio.io/inject=false)'
    );
    const dual = labelled({ 'istio.io/rev': '1-29', 'istio.io/dataplane-mode': 'ambient' });
    expect(podMeshState(annotated, dual, withStoppedRevision).reason).toContain(
      'it opts out of injection (sidecar.istio.io/inject=false), but a restarted pod would be rejected'
    );
  });

  // failurePolicy: Ignore admits the Pod, and nothing injects it.
  it('says new pods start without a sidecar when the stopped webhook fails open', () => {
    const state = namespaceMeshState(labelled({ 'istio.io/rev': '1-29' }), failsOpen);
    expect(state).toMatchObject({
      mode: 'sidecar',
      injectorStopped: ['istio-system/istiod-1-29'],
      injectorEffect:
        'new pods start without a sidecar, as its webhook ignores the failure (failurePolicy: Ignore)',
    });
    expect(podMeshState(plainPod(), labelled({ 'istio.io/rev': '1-29' }), failsOpen).reason).toBe(
      'namespace enables injection but this pod has no sidecar, and a restarted pod would start without a sidecar: each sidecar injector called for it ignores the failure of an istiod scaled to zero'
    );
  });

  it('does not promise a sidecar on restart in a dual-labelled namespace that fails open', () => {
    const ns = labelled({ 'istio.io/rev': '1-29', 'istio.io/dataplane-mode': 'ambient' });
    const state = podMeshState(plainPod(), ns, failsOpen);
    expect(state.reason).toContain(
      'a restarted pod would start without a sidecar: each sidecar injector called for it ignores the failure of an istiod scaled to zero'
    );
    expect(state.reason).not.toContain('would inject a sidecar');
  });

  it('says when whether the injector’s istiod runs could not be checked', () => {
    const refused: InjectorState = {
      loading: false,
      injectors: withBackends(
        namespaceInjectors([{ jsonData: revisionWebhooks('1-29') }]),
        null,
        null
      ).map(injector => ({ ...injector, serving: 'unreadable' as const })),
    };
    expect(namespaceMeshState(labelled({ 'istio.io/rev': '1-29' }), refused)).toEqual({
      mode: 'sidecar',
      reason:
        "namespace labelled istio.io/rev=1-29 (whether a sidecar injector's istiod runs could not be checked)",
      revision: '1-29',
      injectorUnchecked: true,
    });
    expect(podMeshState(plainPod(), labelled({ 'istio.io/rev': '1-29' }), refused).reason).toBe(
      "namespace enables injection but this pod has no sidecar, and a restart may not add a sidecar, or may be rejected: whether a sidecar injector's istiod runs could not be checked"
    );
    // One that fails open next to a running one cannot change what pods get.
    const running = withBackends(
      namespaceInjectors([{ jsonData: revisionWebhooks('1-30', { selects: '1-29' }) }]),
      [istiodService('1-30')],
      [istiodDeployment('1-30', 1)]
    );
    const refusedOpen = namespaceInjectors([
      { jsonData: revisionWebhooks('1-29', { failurePolicy: 'Ignore' }) },
    ]).map(injector => ({ ...injector, serving: 'unreadable' as const }));
    expect(
      namespaceMeshState(labelled({ 'istio.io/rev': '1-29' }), {
        loading: false,
        injectors: [...refusedOpen, ...running],
      })
    ).toEqual({
      mode: 'sidecar',
      reason: 'namespace labelled istio.io/rev=1-29',
      revision: '1-29',
    });
    // Still loading says nothing yet.
    const pending: InjectorState = {
      loading: false,
      injectors: withBackends(
        namespaceInjectors([{ jsonData: revisionWebhooks('1-29') }]),
        null,
        null
      ),
    };
    expect(namespaceMeshState(labelled({ 'istio.io/rev': '1-29' }), pending).reason).toBe(
      'namespace labelled istio.io/rev=1-29'
    );
  });

  it('reports out of mesh when no injector selects istio.io/rev=default', () => {
    const state = namespaceMeshState(revDefault, withoutDefaultTag);
    expect(state).toMatchObject({
      mode: 'out-of-mesh',
      revision: 'default',
      injectorMissing: true,
    });
    expect(state.reason).toBe(
      'namespace labelled istio.io/rev=default, but no sidecar injector webhook selects this namespace'
    );
  });

  // The Namespace page uses the flag to say "install the revision" rather than
  // "add a label"; a namespace with no labels at all must not get it.
  it('flags only a labelled namespace that no injector selects', () => {
    expect(namespaceMeshState(labelled({}), withoutDefaultTag).injectorMissing).toBeUndefined();
    expect(namespaceMeshState(revDefault, withDefaultTag).injectorMissing).toBeUndefined();
    expect(namespaceMeshState(revDefault, unreadable).injectorMissing).toBeUndefined();
    expect(
      namespaceMeshState(
        labelled({ 'istio.io/rev': 'default', 'istio-injection': 'disabled' }),
        withoutDefaultTag
      ).injectorMissing
    ).toBeUndefined();
  });

  // The webhook list answered but holds no Istio injector, for example after
  // the last control plane was removed: nothing will inject.
  it('reports out of mesh when the webhooks were read and none is Istio’s', () => {
    const state = namespaceMeshState(revDefault, { loading: false, injectors: [] });
    expect(state).toMatchObject({ mode: 'out-of-mesh', injectorMissing: true });
  });

  it('reports out of mesh for a revision with no webhook', () => {
    expect(namespaceMeshState(labelled({ 'istio.io/rev': 'canary' }), withDefaultTag).mode).toBe(
      'out-of-mesh'
    );
  });

  it('keeps sidecar but says so when the injectors could not be read', () => {
    expect(namespaceMeshState(revDefault, unreadable)).toEqual({
      mode: 'sidecar',
      reason: 'namespace labelled istio.io/rev=default (sidecar injector not verified)',
      revision: 'default',
      injectorUnverified: true,
    });
  });

  // A present istio-injection label, even an empty one, keeps the revision
  // webhooks from selecting the namespace; the labels alone say as much.
  it.each([undefined, withDefaultTag])(
    'explains why istio-injection="" stops istio.io/rev=default (injectors: %#)',
    injectors => {
      const state = namespaceMeshState(
        labelled({ 'istio.io/rev': 'default', 'istio-injection': '' }),
        injectors
      );
      expect(state).toEqual({
        mode: 'out-of-mesh',
        reason:
          'namespace labelled istio-injection="", which keeps istio.io/rev=default from selecting a revision',
      });
    }
  );

  it('names istio-injection=disabled as the reason on its own', () => {
    expect(namespaceMeshState(labelled({ 'istio-injection': 'disabled' }))).toEqual({
      mode: 'out-of-mesh',
      reason: 'namespace labelled istio-injection=disabled',
    });
  });

  it('gives no restart hint when no injector would add the sidecar', () => {
    const state = podMeshState(plainPod(), revDefault, withoutDefaultTag);
    expect(state.mode).toBe('out-of-mesh');
    expect(state.reason).not.toContain('restart');
    expect(state.reason).toContain('no sidecar injector webhook selects');
  });

  it('keeps the restart hint, marked unverified, when the injectors are unreadable', () => {
    const state = podMeshState(plainPod(), revDefault, unreadable);
    expect(state.mode).toBe('out-of-mesh');
    expect(state.reason).toContain('restart required?');
    expect(state.reason).toContain('sidecar injector not verified');
  });

  describe('with both data plane labels', () => {
    const both = (extra: Record<string, string>) =>
      labelled({ 'istio.io/dataplane-mode': 'ambient', ...extra });

    it.each([
      ['istio-injection=enabled', { 'istio-injection': 'enabled' }],
      ['istio.io/rev=default', { 'istio.io/rev': 'default' }],
    ])('is sidecar when an injector selects %s', (_label, extra) => {
      const state = namespaceMeshState(both(extra), withDefaultTag);
      expect(state.mode).toBe('sidecar');
      expect(state.reason).toContain('ambient is ignored while sidecar injection applies');
    });

    // Nothing will inject, so ztunnel takes the pods as labelled.
    it('is ambient when no injector selects the namespace', () => {
      expect(namespaceMeshState(both({ 'istio.io/rev': 'default' }), withoutDefaultTag)).toEqual({
        mode: 'ambient',
        reason: 'namespace labelled istio.io/dataplane-mode=ambient',
        revision: 'default',
      });
    });

    it('is sidecar, marked unverified, when the injectors cannot be read', () => {
      expect(namespaceMeshState(both({ 'istio-injection': 'enabled' }), unreadable)).toMatchObject({
        mode: 'sidecar',
        injectorUnverified: true,
      });
    });

    it('is ambient when injection is switched off', () => {
      expect(namespaceMeshState(both({ 'istio-injection': 'disabled' })).mode).toBe('ambient');
    });

    // Istio marks the pods it enrolled; the labels alone say the same with no
    // ztunnel installed.
    const enrolled = (annotations: Record<string, string> = {}) =>
      asObj({
        metadata: {
          name: 'app',
          namespace: 'apps',
          annotations: { 'ambient.istio.io/redirection': 'enabled', ...annotations },
        },
        spec: { containers: [] },
      });

    it('does not claim ambient for a pod Istio has not enrolled', () => {
      const state = podMeshState(
        plainPod(),
        both({ 'istio-injection': 'enabled' }),
        withDefaultTag
      );
      expect(state.mode).toBe('out-of-mesh');
      expect(state.reason).toContain('has not marked it enrolled in ambient');
      expect(state.reason).not.toContain('so ztunnel captures it');
    });

    // istio-cni only leaves out pods that have a sidecar.
    it('keeps a pod without a sidecar in ambient once enrolled', () => {
      const state = podMeshState(
        enrolled(),
        both({ 'istio-injection': 'enabled' }),
        withDefaultTag
      );
      expect(state.mode).toBe('ambient');
      expect(state.reason).toContain('a restart would inject a sidecar');
    });

    // With the webhooks unread, the default tag may be gone: a restart then
    // leaves the pod in ambient, so the hint cannot be a promise.
    it('keeps the restart hint conditional when the injectors are unreadable', () => {
      const state = podMeshState(enrolled(), both({ 'istio.io/rev': 'default' }), unreadable);
      expect(state.mode).toBe('ambient');
      expect(state.reason).not.toContain('a restart would inject');
      expect(state.reason).toContain('only if a sidecar injector selects the namespace');
    });

    // Measured on kind: an opted-out pod is in ambient, and a restart changes nothing.
    it('does not promise a sidecar on restart to a pod that opts out', () => {
      const pod = enrolled({ 'sidecar.istio.io/inject': 'false' });
      const state = podMeshState(pod, both({ 'istio-injection': 'enabled' }), withDefaultTag);
      expect(state.mode).toBe('ambient');
      expect(state.reason).toContain('opts out of injection');
      expect(state.reason).not.toContain('restart');
    });

    it('reads a pod with a sidecar as sidecar', () => {
      const pod = asObj({
        metadata: { name: 'app', namespace: 'apps' },
        spec: { containers: [{ name: 'istio-proxy' }] },
      });
      expect(podMeshState(pod, both({ 'istio-injection': 'enabled' })).mode).toBe('sidecar');
    });
  });

  // Measured on kind: dataplane-mode=none keeps pods out of ambient, but the
  // injector does not look at it, so new pods still get a sidecar.
  describe('with dataplane-mode=none and an injection label', () => {
    const noneInj = labelled({
      'istio.io/dataplane-mode': 'none',
      'istio-injection': 'enabled',
    });

    it('is sidecar while an injector selects the namespace', () => {
      const state = namespaceMeshState(noneInj, withDefaultTag);
      expect(state.mode).toBe('sidecar');
      expect(state.reason).toContain('dataplane-mode=none only keeps pods out of ambient');
    });

    it('is out of mesh when nothing would inject', () => {
      expect(namespaceMeshState(noneInj, withoutDefaultTag)).toEqual({
        mode: 'out-of-mesh',
        reason: 'namespace labelled istio.io/dataplane-mode=none',
      });
    });

    it('asks for a restart of a pod that predates the label', () => {
      const state = podMeshState(plainPod(), noneInj, withDefaultTag);
      expect(state.mode).toBe('out-of-mesh');
      expect(state.reason).toContain('restart required');
    });
  });

  it('keeps dataplane-mode=none on its own out of the mesh', () => {
    expect(namespaceMeshState(labelled({ 'istio.io/dataplane-mode': 'none' }))).toEqual({
      mode: 'out-of-mesh',
      reason: 'namespace labelled istio.io/dataplane-mode=none',
    });
  });

  describe('pod-level cases around the namespace labels', () => {
    it('takes a pod’s own ambient label', () => {
      const pod = asObj({
        metadata: {
          name: 'app',
          namespace: 'apps',
          labels: { 'istio.io/dataplane-mode': 'ambient' },
        },
        spec: { containers: [] },
      });
      expect(podMeshState(pod, labelled({})).mode).toBe('ambient');
    });

    it('does not guess when the namespace cannot be read', () => {
      expect(podMeshState(plainPod(), null).mode).toBe('unknown');
    });

    it('leaves an opted-out pod in a sidecar namespace out of the mesh', () => {
      const pod = asObj({
        metadata: {
          name: 'app',
          namespace: 'apps',
          annotations: { 'sidecar.istio.io/inject': 'false' },
        },
        spec: { containers: [] },
      });
      const state = podMeshState(pod, labelled({ 'istio-injection': 'enabled' }), withDefaultTag);
      expect(state).toMatchObject({ mode: 'out-of-mesh' });
      expect(state.reason).toContain('injection disabled on the pod');
    });

    it('reads an injection opt-out given as a pod label too', () => {
      const pod = asObj({
        metadata: {
          name: 'app',
          namespace: 'apps',
          labels: { 'sidecar.istio.io/inject': 'false' },
        },
        spec: { containers: [] },
      });
      const state = podMeshState(
        pod,
        labelled({ 'istio.io/dataplane-mode': 'ambient', 'istio-injection': 'enabled' }),
        withDefaultTag
      );
      expect(state.reason).toContain('opts out of injection');
    });
  });

  it('reads dataplane-mode=none with istio.io/rev=default as sidecar while injected', () => {
    const state = namespaceMeshState(
      labelled({ 'istio.io/dataplane-mode': 'none', 'istio.io/rev': 'default' }),
      withDefaultTag
    );
    expect(state.mode).toBe('sidecar');
  });

  it('keeps dataplane-mode=none out of the mesh when injection is switched off', () => {
    expect(
      namespaceMeshState(
        labelled({ 'istio.io/dataplane-mode': 'none', 'istio-injection': 'disabled' })
      ).mode
    ).toBe('out-of-mesh');
  });

  it('flags only a namespace with both labels as having ambient pods', () => {
    expect(
      namespaceMeshState(labelled({ 'istio-injection': 'enabled' }), withDefaultTag).ambientIgnored
    ).toBeUndefined();
    expect(
      namespaceMeshState(
        labelled({ 'istio.io/dataplane-mode': 'ambient', 'istio-injection': 'enabled' }),
        unreadable
      )
    ).toMatchObject({ mode: 'sidecar', injectorUnverified: true, ambientIgnored: true });
  });

  // istio-cni cannot redirect a network namespace the pod does not own.
  it.each([
    ['an ambient namespace', { 'istio.io/dataplane-mode': 'ambient' }, {}],
    ['its own ambient label', {}, { 'istio.io/dataplane-mode': 'ambient' }],
  ])('leaves a host-network pod out of the mesh despite %s', (_label, nsLabels, podLabels) => {
    const pod = asObj({
      metadata: { name: 'app', namespace: 'apps', labels: podLabels },
      spec: { hostNetwork: true, containers: [] },
    });
    const state = podMeshState(pod, labelled(nsLabels));
    expect(state.mode).toBe('out-of-mesh');
    expect(state.reason).toContain('host-network');
  });

  it('passes the injectors through to a workload’s pods', () => {
    const state = workloadMeshState([plainPod()], revDefault, withoutDefaultTag);
    expect(state?.reason).toContain('no sidecar injector webhook selects');
  });
});

const pod = (match: string) => pods.find(p => p.metadata.name.includes(match));

describe('istioInfraRole', () => {
  it('recognises ztunnel, which runs a container named istio-proxy', () => {
    expect(istioInfraRole(asObj(pod('ztunnel')))).toBe('Istio ztunnel');
  });

  it('recognises a waypoint proxy by its managed-gateway labels', () => {
    expect(istioInfraRole(asObj(pod('waypoint')))).toBe('waypoint proxy');
  });

  it('recognises the control plane and the CNI installer', () => {
    expect(istioInfraRole(asObj(pod('istiod')))).toBe('Istio istiod');
    expect(istioInfraRole(asObj(pod('istio-cni')))).toBe('Istio istio-cni');
  });

  it('does not claim ordinary application pods', () => {
    expect(istioInfraRole(asObj(pod('reviews')))).toBeUndefined();
    expect(istioInfraRole(asObj(pod('orders')))).toBeUndefined();
  });
});

describe('podMeshState', () => {
  // Regression: ztunnel and waypoint pods both run an `istio-proxy` container,
  // so sniffing containers alone labelled them "Sidecar" on an ambient cluster.
  it('classifies ztunnel as Istio infrastructure, not a sidecar workload', () => {
    const state = podMeshState(asObj(pod('ztunnel')), asObj(ns('istio-system')));
    expect(state.mode).toBe('infra');
    expect(state.reason).toContain('ztunnel');
  });

  it('classifies a waypoint proxy as infrastructure, not a sidecar workload', () => {
    const state = podMeshState(asObj(pod('waypoint')), asObj(ns('legacy')));
    expect(state.mode).toBe('infra');
    expect(state.reason).toContain('waypoint');
  });

  it('classifies istiod and the CNI installer as infrastructure', () => {
    expect(podMeshState(asObj(pod('istiod')), asObj(ns('istio-system'))).mode).toBe('infra');
    expect(podMeshState(asObj(pod('istio-cni')), asObj(ns('istio-system'))).mode).toBe('infra');
  });

  it('still reports sidecar for a real injected workload carrying dataplane-mode=none', () => {
    // Istio stamps dataplane-mode=none onto injected pods to keep them out of
    // ambient, so that label must not be treated as an opt-out on its own.
    const injected = asObj({
      metadata: { name: 'app', namespace: 'legacy', labels: { 'istio.io/dataplane-mode': 'none' } },
      spec: { containers: [{ name: 'app' }, { name: 'istio-proxy' }] },
    });
    expect(podMeshState(injected, asObj(ns('legacy'))).mode).toBe('sidecar');
  });

  it('reports ambient for an uninjected pod in an ambient namespace', () => {
    const pod = pods.find(p => p.metadata.namespace === 'shop');
    expect(pod).toBeDefined();
    const state = podMeshState(asObj(pod), asObj(ns('shop')));
    expect(state.mode).toBe('ambient');
  });

  it('reports sidecar when an istio-proxy container is present', () => {
    const fake = asObj({
      metadata: { name: 'p', namespace: 'legacy' },
      spec: { containers: [{ name: 'app' }, { name: 'istio-proxy' }] },
    });
    expect(podMeshState(fake, asObj(ns('legacy'))).mode).toBe('sidecar');
  });

  it('reports sidecar when istio-proxy runs as a native sidecar init container', () => {
    const fake = asObj({
      metadata: { name: 'p', namespace: 'legacy' },
      spec: {
        initContainers: [{ name: 'istio-init' }, { name: 'istio-proxy', restartPolicy: 'Always' }],
        containers: [{ name: 'app' }],
      },
    });
    expect(podMeshState(fake, asObj(ns('legacy'))).mode).toBe('sidecar');
  });

  it('does not treat a non-restartable istio-proxy init container as a sidecar', () => {
    const fake = asObj({
      metadata: { name: 'p', namespace: 'legacy' },
      spec: { initContainers: [{ name: 'istio-proxy' }], containers: [{ name: 'app' }] },
    });
    expect(podMeshState(fake, asObj(ns('legacy'))).mode).toBe('out-of-mesh');
  });

  it('finds the proxy container of a native sidecar, so its image can be shown', () => {
    const fake = asObj({
      metadata: { name: 'p', namespace: 'legacy' },
      spec: {
        initContainers: [{ name: 'istio-proxy', image: 'proxyv2:1.30.1', restartPolicy: 'Always' }],
        containers: [{ name: 'app' }],
      },
    });
    expect(proxyContainer(fake)?.image).toBe('proxyv2:1.30.1');
  });

  it('flags a pod in an injection-enabled namespace that has no sidecar', () => {
    const fake = asObj({
      metadata: { name: 'p', namespace: 'legacy' },
      spec: { containers: [{ name: 'app' }] },
    });
    const state = podMeshState(fake, asObj(ns('legacy')));
    expect(state.mode).toBe('out-of-mesh');
    expect(state.reason).toContain('restart');
  });

  it('does not ask for a restart of a host-network pod, which the injector skips', () => {
    const fake = asObj({
      metadata: { name: 'p', namespace: 'legacy' },
      spec: { hostNetwork: true, containers: [{ name: 'app' }] },
    });
    const state = podMeshState(fake, asObj(ns('legacy')));
    expect(state.mode).toBe('out-of-mesh');
    expect(state.reason).toContain('host-network');
    expect(state.reason).not.toContain('restart');
  });

  it('honours a pod-level opt-out of ambient', () => {
    const fake = asObj({
      metadata: { name: 'p', namespace: 'shop', labels: { 'istio.io/dataplane-mode': 'none' } },
      spec: { containers: [{ name: 'app' }] },
    });
    expect(podMeshState(fake, asObj(ns('shop'))).mode).toBe('out-of-mesh');
  });
});

describe('resolveWaypoint', () => {
  it('inherits the namespace default waypoint', () => {
    const binding = resolveWaypoint(asObj(svc('reviews')), asObj(ns('shop')));
    expect(binding.name).toBe('shop-waypoint');
    expect(binding.source).toBe('namespace');
    expect(binding.disabled).toBe(false);
  });

  it('honours an object-level opt-out that overrides the namespace default', () => {
    const binding = resolveWaypoint(asObj(svc('orders')), asObj(ns('shop')));
    expect(binding.disabled).toBe(true);
    expect(binding.source).toBe('object');
    expect(binding.name).toBeUndefined();
  });

  it('returns no binding for a namespace without the label', () => {
    expect(resolveWaypoint(asObj(ns('nomesh')), asObj(ns('nomesh'))).name).toBeUndefined();
  });
});

describe('waypoint fixtures', () => {
  it('captured both waypoint Gateways', () => {
    expect(waypoints.map(w => w.metadata.name).sort()).toEqual([
      'orphan-waypoint',
      'shop-waypoint',
    ]);
    waypoints.forEach(w => expect(w.spec.gatewayClassName).toBe('istio-waypoint'));
  });
});

describe('parseHost', () => {
  it('parses a fully qualified cluster host', () => {
    const p = parseHost('reviews.shop.svc.cluster.local');
    expect(p).toMatchObject({ serviceName: 'reviews', namespace: 'shop', isClusterLocal: true });
  });

  it('resolves a short name against the resource namespace', () => {
    expect(parseHost('reviews', 'shop')).toMatchObject({
      serviceName: 'reviews',
      namespace: 'shop',
    });
  });

  it('treats a public domain as external, not name.namespace', () => {
    expect(parseHost('payments.example.com').isClusterLocal).toBe(false);
    expect(parseHost('api.com').isClusterLocal).toBe(false);
  });

  it('extracts the namespace scope from the ns/host form', () => {
    expect(parseHost('istio-system/*')).toMatchObject({ scope: 'istio-system', isWildcard: true });
  });

  it('marks wildcards', () => {
    expect(parseHost('*.example.com').isWildcard).toBe(true);
  });
});

describe('hostMatchesService', () => {
  it('matches the real DestinationRule host to its Service', () => {
    expect(hostMatchesService('reviews.shop.svc.cluster.local', 'reviews', 'shop')).toBe(true);
  });

  it('matches a short host against the rule namespace', () => {
    expect(hostMatchesService('reviews', 'reviews', 'shop', 'shop')).toBe(true);
  });

  it('does not match a different namespace', () => {
    expect(hostMatchesService('reviews.other.svc.cluster.local', 'reviews', 'shop')).toBe(false);
  });

  it('matches "*"', () => {
    expect(hostMatchesService('*', 'reviews', 'shop')).toBe(true);
  });

  it('matches a suffix wildcard', () => {
    expect(hostMatchesService('*.shop.svc.cluster.local', 'reviews', 'shop')).toBe(true);
  });

  // The `ns/host` form Sidecar egress uses restricts which namespace the host
  // may resolve in. Stripping the prefix instead of honouring it made a host
  // scoped to one namespace match Services in every namespace.
  it('honours a namespace scope that matches', () => {
    expect(hostMatchesService('shop/*.shop.svc.cluster.local', 'reviews', 'shop')).toBe(true);
  });

  it('rejects a host scoped to a different namespace', () => {
    expect(hostMatchesService('other/*.shop.svc.cluster.local', 'reviews', 'shop')).toBe(false);
    expect(hostMatchesService('other/reviews.shop.svc.cluster.local', 'reviews', 'shop')).toBe(
      false
    );
  });

  it('treats the "*" scope as any namespace', () => {
    expect(hostMatchesService('*/reviews.shop.svc.cluster.local', 'reviews', 'shop')).toBe(true);
  });

  it('resolves the "." scope against the namespace declaring the host', () => {
    expect(hostMatchesService('./reviews', 'reviews', 'shop', 'shop')).toBe(true);
    expect(hostMatchesService('./reviews.shop.svc.cluster.local', 'reviews', 'shop', 'other')).toBe(
      false
    );
  });

  it('builds the canonical FQDN', () => {
    expect(serviceFqdn('reviews', 'shop')).toBe('reviews.shop.svc.cluster.local');
  });
});

describe('namespaceOf', () => {
  const nsIn = (cluster: string, name: string) => ({ cluster, metadata: { name } } as any);
  const podIn = (cluster: string, namespace: string) =>
    ({ cluster, metadata: { name: 'p', namespace } } as any);

  it('takes the namespace of the same cluster, in a multi-cluster view', () => {
    const a = nsIn('a', 'shop');
    const b = nsIn('b', 'shop');
    expect(namespaceOf(podIn('b', 'shop'), [a, b])).toBe(b);
  });

  it('is null when the namespace is not listed yet', () => {
    expect(namespaceOf(podIn('a', 'shop'), null)).toBeNull();
    expect(namespaceOf(podIn('a', 'shop'), [nsIn('a', 'other')])).toBeNull();
  });
});

describe('workloadPods', () => {
  const workload = (selector: any, namespace = 'legacy') =>
    asObj({ metadata: { name: 'w', namespace }, spec: { selector } });
  const labelled = (namespace: string, labels: Record<string, string>) =>
    asObj({ metadata: { name: 'p', namespace, labels }, spec: {} });

  it('takes the pods its selector matches, in its own namespace only', () => {
    const mine = labelled('legacy', { app: 'web', extra: 'x' });
    const otherApp = labelled('legacy', { app: 'api' });
    const otherNamespace = labelled('shop', { app: 'web' });
    expect(
      workloadPods(workload({ matchLabels: { app: 'web' } }), [mine, otherApp, otherNamespace])
    ).toEqual([mine]);
  });

  it('takes the pods of its own cluster only, in a multi-cluster view', () => {
    const inCluster = (cluster: string, obj: any) => ({ ...obj, cluster });
    const mine = inCluster('a', labelled('legacy', { app: 'web' }));
    const twin = inCluster('b', labelled('legacy', { app: 'web' }));
    const w = inCluster('a', workload({ matchLabels: { app: 'web' } }));
    expect(workloadPods(w, [mine, twin])).toEqual([mine]);
  });

  it('leaves out evicted and completed pods', () => {
    const live = labelled('legacy', { app: 'web' });
    const evicted = asObj({
      metadata: { name: 'gone', namespace: 'legacy', labels: { app: 'web' } },
      spec: {},
      status: { phase: 'Failed' },
    });
    expect(workloadPods(workload({ matchLabels: { app: 'web' } }), [live, evicted])).toEqual([
      live,
    ]);
  });

  it('does not claim every pod when the workload has no selector', () => {
    const any = labelled('legacy', { app: 'web' });
    expect(workloadPods(workload(undefined), [any])).toEqual([]);
    expect(workloadPods(workload({ matchLabels: {} }), [any])).toEqual([]);
  });
});

describe('workloadMeshState', () => {
  const injected = asObj({
    metadata: { name: 'new', namespace: 'legacy' },
    spec: { containers: [{ name: 'app' }, { name: 'istio-proxy' }] },
  });
  const stale = asObj({
    metadata: { name: 'old', namespace: 'legacy' },
    spec: { containers: [{ name: 'app' }] },
  });

  it('reports sidecar when every pod has the proxy', () => {
    const state = workloadMeshState([injected, injected], asObj(ns('legacy')));
    expect(state?.mode).toBe('sidecar');
    expect(state?.share).toBeUndefined();
  });

  // The namespace got istio-injection=enabled after one pod had started.
  it('counts the pods that still have no sidecar instead of claiming sidecar', () => {
    const state = workloadMeshState([injected, stale, injected], asObj(ns('legacy')));
    expect(state?.mode).toBe('sidecar');
    expect(state?.share).toBe('2/3');
    expect(state?.reason).toContain('1 of 3 pods');
    expect(state?.reason).toContain('restart');
  });

  it('agrees with the pod list when no pod was injected', () => {
    const state = workloadMeshState([stale], asObj(ns('legacy')));
    expect(state).toEqual(podMeshState(stale, asObj(ns('legacy'))));
  });

  it('has nothing to say about a workload without pods', () => {
    expect(workloadMeshState([], asObj(ns('legacy')))).toBeUndefined();
  });
});

describe('waypoint coverage across clusters', () => {
  // `istioctl waypoint apply` names every waypoint `waypoint`, so two selected
  // clusters often both have default/waypoint.
  const obj = (cluster: string, metadata: any, extra: any = {}) =>
    ({ cluster, metadata, jsonData: { metadata }, ...extra } as any);
  const useWaypoint = { 'istio.io/use-waypoint': 'waypoint' };
  const namespaces = [
    obj('a', { name: 'default' }),
    obj('b', { name: 'default', labels: useWaypoint }),
    obj('a', { name: 'shop' }),
    obj('b', { name: 'shop', labels: useWaypoint }),
  ];

  it('counts a namespace only for the waypoint in its own cluster', () => {
    const coverage = waypointCoverage(namespaces, []);
    expect(coverage.get(waypointKey('b', 'default', 'waypoint'))?.namespaces).toEqual(['default']);
    expect(coverage.get(waypointKey('a', 'default', 'waypoint'))).toBeUndefined();
  });

  it("counts a Service's own label only for the waypoint in its own cluster", () => {
    const services = [
      obj('a', { name: 'cart', namespace: 'shop' }),
      obj('b', { name: 'cart', namespace: 'shop', labels: useWaypoint }),
    ];
    const coverage = waypointCoverage(namespaces, services);
    expect(coverage.get(waypointKey('b', 'shop', 'waypoint'))?.services).toEqual([
      { name: 'cart', namespace: 'shop', source: 'object' },
    ]);
    expect(coverage.get(waypointKey('a', 'shop', 'waypoint'))).toBeUndefined();
  });
});
