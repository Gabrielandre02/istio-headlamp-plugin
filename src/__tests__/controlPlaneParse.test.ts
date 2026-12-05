import { describe, expect, it } from 'vitest';
import {
  ControlPlaneInputs,
  controlPlaneNamespace,
  controlPlaneNamespaceKnown,
  controlPlaneStatus,
  crdState,
  DataPlaneGap,
  DataPlaneInputs,
  dataPlaneNamespaces,
  dataPlaneResourceUnknown,
  dataPlaneStatus,
  dataPlaneUnknownDetail,
  dataPlaneUnknownReasons,
  dataPlaneUnknownReasonText,
  forbiddenDataPlaneNamespaces,
  isIstiod,
  istiodVersion,
  managedControlPlanes,
  managedLookup,
  managedStatusNote,
} from '../lib/controlPlaneParse';

const istiod = (namespace: string, name = 'istiod') => ({ metadata: { name, namespace } });

describe('controlPlaneNamespace', () => {
  it('uses the namespace istiod runs in', () => {
    expect(controlPlaneNamespace([istiod('aks-istio-system', 'istiod-asm-1-30')])).toBe(
      'aks-istio-system'
    );
  });

  it('prefers istio-system when istiod runs in several namespaces', () => {
    expect(controlPlaneNamespace([istiod('a-mesh'), istiod('istio-system')])).toBe('istio-system');
  });

  it('picks the same namespace whatever order the API lists them in', () => {
    expect(controlPlaneNamespace([istiod('mesh-b'), istiod('mesh-a')])).toBe('mesh-a');
    expect(controlPlaneNamespace([istiod('mesh-a'), istiod('mesh-b')])).toBe('mesh-a');
  });

  it('falls back to istio-system when no istiod is found', () => {
    expect(controlPlaneNamespace([])).toBe('istio-system');
  });
});

describe('controlPlaneNamespaceKnown', () => {
  it('knows the namespace istiod was found in, even if another scope failed', () => {
    expect(controlPlaneNamespaceKnown(true, 'complete')).toBe(true);
    expect(controlPlaneNamespaceKnown(true, 'partial')).toBe(true);
  });

  it('trusts the istio-system fallback only after a lookup that answered', () => {
    expect(controlPlaneNamespaceKnown(false, 'complete')).toBe(true);
  });

  // A 500 hides an istiod outside istio-system as well as a 403 does.
  it('does not trust the fallback after a failed or pending lookup', () => {
    expect(controlPlaneNamespaceKnown(false, 'unreadable')).toBe(false);
    expect(controlPlaneNamespaceKnown(false, 'partial')).toBe(false);
    expect(controlPlaneNamespaceKnown(false, 'loading')).toBe(false);
  });
});

/**
 * ztunnel and istio-cni are looked for next to istiod. When the cluster-wide
 * istiod lookup fails, only istio-system and kube-system are searched, and an
 * empty answer there says nothing about a custom namespace (#58).
 */
describe('dataPlaneStatus', () => {
  // The cluster-wide Deployment list was refused; the fallback namespaces
  // answered and held no istiod, ztunnel or istio-cni.
  const undiscovered: DataPlaneInputs = {
    discovery: 'unreadable',
    istiodFound: false,
    istiodList: 'complete',
    daemonSetsLoading: false,
    daemonSetErrors: [],
    ztunnelFound: false,
    cniFound: false,
  };
  const discovered: DataPlaneInputs = { ...undiscovered, discovery: 'complete' };

  it('keeps a missing ztunnel unknown when only the fallback namespaces were searched', () => {
    expect(dataPlaneStatus(undiscovered)).toEqual({
      loading: false,
      ztunnelUnknown: true,
      cniUnknown: true,
      namespaceUnconfirmed: true,
      listFailed: false,
    });
  });

  // Discovery is incomplete when some scope failed, not only when all did.
  it('treats a partial lookup that found no istiod as undiscovered', () => {
    expect(dataPlaneStatus({ ...undiscovered, discovery: 'partial' }).ztunnelUnknown).toBe(true);
  });

  it('keeps a ztunnel found in a fallback namespace', () => {
    const status = dataPlaneStatus({ ...undiscovered, ztunnelFound: true });
    expect(status.ztunnelUnknown).toBe(false);
    // istio-cni may still sit next to istiod, wherever that is.
    expect(status.cniUnknown).toBe(true);
  });

  it('reads a missing ztunnel as absent once the namespace was discovered', () => {
    expect(dataPlaneStatus(discovered)).toEqual({
      loading: false,
      ztunnelUnknown: false,
      cniUnknown: false,
      namespaceUnconfirmed: false,
      listFailed: false,
    });
  });

  // istio-system wins discovery whenever istiod runs there, so finding one in
  // the fallback settles the namespace the failed lookup could not.
  it('settles the namespace by an istiod found in istio-system', () => {
    const status = dataPlaneStatus({ ...undiscovered, istiodFound: true });
    expect(status.namespaceUnconfirmed).toBe(false);
    expect(status.ztunnelUnknown).toBe(false);
  });

  it('does not settle it when istio-system could not be listed either', () => {
    expect(dataPlaneStatus({ ...undiscovered, istiodList: 'unreadable' }).ztunnelUnknown).toBe(
      true
    );
  });

  // A pending lookup leaves istio-system as the namespace for now; calling the
  // empty answer there "unknown" would flash before the real one is read.
  it('waits for the lookup and the fallback istiod list', () => {
    for (const pending of [
      { ...undiscovered, discovery: 'loading' as const },
      { ...undiscovered, istiodList: 'loading' as const },
      { ...discovered, daemonSetsLoading: true },
    ]) {
      expect(dataPlaneStatus(pending)).toMatchObject({
        loading: true,
        ztunnelUnknown: false,
        cniUnknown: false,
      });
    }
  });

  it('does not wait on a pending fallback list once the lookup answered', () => {
    expect(dataPlaneStatus({ ...discovered, istiodList: 'loading' }).loading).toBe(false);
  });

  it('keeps DaemonSet failures unknown after a complete discovery', () => {
    expect(dataPlaneStatus({ ...discovered, daemonSetErrors: [{ status: 403 }] })).toMatchObject({
      ztunnelUnknown: true,
      namespaceUnconfirmed: false,
      listFailed: true,
    });
  });

  it('reads a 404 as an answer', () => {
    expect(dataPlaneStatus({ ...discovered, daemonSetErrors: [{ status: 404 }] })).toMatchObject({
      ztunnelUnknown: false,
      listFailed: false,
    });
  });
});

describe('dataPlaneUnknownReasons', () => {
  const gap: DataPlaneGap = {
    dataPlaneNamespaceUnconfirmed: false,
    dataPlaneListFailed: false,
    dataPlaneNamespaces: ['istio-system', 'kube-system'],
    dataPlaneForbiddenNamespaces: [],
  };

  it('names the namespaces searched when istiod could not be found', () => {
    const undiscovered = { ...gap, dataPlaneNamespaceUnconfirmed: true };
    expect(dataPlaneUnknownReasons(undiscovered)).toEqual([
      {
        text: 'the namespace istiod runs in could not be found (the cluster-wide Deployment list failed), so DaemonSets were looked for only in ',
        namespaces: ['istio-system', 'kube-system'],
      },
    ]);
    expect(dataPlaneUnknownReasonText(undiscovered)).toEqual([
      'the namespace istiod runs in could not be found (the cluster-wide Deployment list failed), so DaemonSets were looked for only in istio-system, kube-system',
    ]);
    expect(dataPlaneUnknownDetail(undiscovered)).toBe('istiod namespace not found');
  });

  it('names the namespaces that refused the DaemonSet list', () => {
    const denied = {
      ...gap,
      dataPlaneListFailed: true,
      dataPlaneForbiddenNamespaces: ['kube-system'],
    };
    expect(dataPlaneUnknownReasons(denied)).toEqual([
      { text: 'DaemonSet access was denied in ', namespaces: ['kube-system'] },
    ]);
    expect(dataPlaneUnknownReasonText(denied)).toEqual([
      'DaemonSet access was denied in kube-system',
    ]);
    expect(dataPlaneUnknownDetail(denied)).toBe('Access denied in kube-system');
  });

  // A 500 is no refusal; saying "denied" would send someone after RBAC.
  it('does not call a failure without a 403 a denial', () => {
    const failed = { ...gap, dataPlaneListFailed: true };
    expect(dataPlaneUnknownReasonText(failed)).toEqual([
      'DaemonSets could not be listed in one or more namespaces',
    ]);
    expect(dataPlaneUnknownReasons(failed)[0].namespaces).toEqual([]);
    expect(dataPlaneUnknownDetail(failed)).toBe('DaemonSet listing failed');
  });

  it('gives both causes, in the same order as the stat card', () => {
    const both = {
      ...gap,
      dataPlaneNamespaceUnconfirmed: true,
      dataPlaneListFailed: true,
      dataPlaneForbiddenNamespaces: ['kube-system'],
    };
    expect(dataPlaneUnknownReasonText(both)).toEqual([
      'DaemonSet access was denied in kube-system',
      expect.stringContaining('the namespace istiod runs in could not be found'),
    ]);
    expect(dataPlaneUnknownDetail(both)).toBe(
      'Access denied in kube-system; istiod namespace not found'
    );
  });

  it('says nothing when nothing is missing', () => {
    expect(dataPlaneUnknownReasons(gap)).toEqual([]);
    expect(dataPlaneUnknownReasonText(gap)).toEqual([]);
    expect(dataPlaneUnknownDetail(gap)).toBe('');
  });
});

describe('isIstiod', () => {
  it('matches revisioned istiod names', () => {
    expect(isIstiod({ metadata: { name: 'istiod-asm-1-30' } })).toBe(true);
  });

  it('matches the app=istiod label used for discovery, whatever the name', () => {
    expect(isIstiod({ metadata: { name: 'pilot', labels: { app: 'istiod' } } })).toBe(true);
  });

  it('ignores other Deployments', () => {
    expect(isIstiod({ metadata: { name: 'istio-ingressgateway', labels: { app: 'istio' } } })).toBe(
      false
    );
  });
});

describe('dataPlaneNamespaces', () => {
  it('still looks in istio-system when istiod runs elsewhere', () => {
    expect(dataPlaneNamespaces('aks-istio-system')).toEqual([
      'aks-istio-system',
      'istio-system',
      'kube-system',
    ]);
  });

  it('lists istio-system once', () => {
    expect(dataPlaneNamespaces('istio-system')).toEqual(['istio-system', 'kube-system']);
  });

  it('lists kube-system once when istiod runs there', () => {
    expect(dataPlaneNamespaces('kube-system')).toEqual(['kube-system', 'istio-system']);
  });
});

describe('dataPlaneResourceUnknown', () => {
  const forbidden = { status: 403 };
  const notFound = { status: 404 };

  it('is unknown when a namespace was forbidden and no ztunnel was found', () => {
    expect(dataPlaneResourceUnknown([forbidden], false)).toBe(true);
  });

  it('is settled by a ztunnel that was found, whatever the other namespaces did', () => {
    expect(dataPlaneResourceUnknown([forbidden], true)).toBe(false);
  });

  it('reads an absent ztunnel as absent when every namespace answered', () => {
    expect(dataPlaneResourceUnknown([], false)).toBe(false);
    expect(dataPlaneResourceUnknown(null, false)).toBe(false);
    expect(dataPlaneResourceUnknown(undefined, false)).toBe(false);
  });

  it('reads a 404 as an answer, not as unknown', () => {
    expect(dataPlaneResourceUnknown([notFound], false)).toBe(false);
  });

  // A server error answers nothing about ztunnel, no more than a 403 does.
  it('is unknown when listing failed with a server error or no status', () => {
    expect(dataPlaneResourceUnknown([{ status: 500 }], false)).toBe(true);
    expect(dataPlaneResourceUnknown([{}], false)).toBe(true);
  });

  it('is unknown when one namespace of several was forbidden', () => {
    expect(dataPlaneResourceUnknown([null, forbidden, undefined], false)).toBe(true);
  });

  it('returns only namespaces where DaemonSet listing was forbidden', () => {
    expect(
      forbiddenDataPlaneNamespaces([
        { status: 403, namespace: 'kube-system' },
        { status: 404, namespace: 'istio-system' },
        { status: 403, namespace: 'kube-system' },
        null,
      ])
    ).toEqual(['kube-system']);
  });

  it('does not invent a namespace when an error has none', () => {
    expect(forbiddenDataPlaneNamespaces([{ status: 403 }])).toEqual([]);
  });
});

describe('managedControlPlanes', () => {
  const revision = (name: string, conditions?: any[]) => ({
    metadata: { name },
    status: conditions ? { conditions } : undefined,
  });

  it('reads the channel and the Reconciled condition of a GKE ControlPlaneRevision', () => {
    const managed = managedControlPlanes([
      revision('asm-managed', [
        { type: 'Reconciled', status: 'True' },
        { type: 'Stalled', status: 'False' },
      ]),
    ]);
    expect(managed).toEqual([{ name: 'asm-managed', reconciled: true }]);
  });

  it('reports a revision GKE has not reconciled', () => {
    expect(
      managedControlPlanes([
        revision('asm-managed-rapid', [{ type: 'Reconciled', status: 'False' }]),
      ])
    ).toEqual([{ name: 'asm-managed-rapid', reconciled: false }]);
  });

  it('leaves reconciliation unknown before GKE reports a status', () => {
    expect(managedControlPlanes([revision('asm-managed-stable')])).toEqual([
      { name: 'asm-managed-stable', reconciled: undefined },
    ]);
  });

  it('does not call a Reconciled=Unknown revision not reconciled', () => {
    expect(
      managedControlPlanes([revision('asm-managed', [{ type: 'Reconciled', status: 'Unknown' }])])
    ).toEqual([{ name: 'asm-managed', reconciled: undefined }]);
  });

  it('finds nothing on a cluster without managed revisions', () => {
    expect(managedControlPlanes([])).toEqual([]);
  });
});

describe('managedStatusNote', () => {
  it('says nothing when every revision is reconciled', () => {
    expect(managedStatusNote([{ name: 'asm-managed', reconciled: true }])).toBe('');
  });

  it('reports a pending status instead of calling it not reconciled', () => {
    expect(managedStatusNote([{ name: 'asm-managed' }])).toBe(' (status pending)');
  });

  it('prefers not reconciled when revisions disagree', () => {
    expect(
      managedStatusNote([{ name: 'asm-managed' }, { name: 'asm-managed-rapid', reconciled: false }])
    ).toBe(' (not reconciled)');
  });
});

describe('crdState', () => {
  const name = 'controlplanerevisions.mesh.cloud.google.com';

  it('reads a denied CRD list as unreadable, even with the empty list a failed probe returns', () => {
    expect(crdState([], { status: 403 }, name)).toBe('unreadable');
  });

  it('tells present from absent once the list is in', () => {
    expect(crdState([{ metadata: { name } }], null, name)).toBe('present');
    expect(crdState([{ metadata: { name: 'other' } }], null, name)).toBe('absent');
  });

  it('is loading until the list or an error arrives', () => {
    expect(crdState(null, null, name)).toBe('loading');
  });
});

describe('managedLookup', () => {
  const forbidden = [{ status: 403 }];

  it('ignores a 403 on a cluster whose CRD list has no ControlPlaneRevision', () => {
    // Kubernetes answers 403 for a resource that does not exist when the
    // account is restricted, so the 403 alone says nothing about GKE.
    expect(managedLookup('absent', false, forbidden)).toBe('settled');
  });

  it('does not wait for the revisions when the CRD is known to be absent', () => {
    expect(managedLookup('absent', false, null)).toBe('settled');
  });

  it('reports forbidden when the CRD exists but cannot be listed', () => {
    expect(managedLookup('present', false, forbidden)).toBe('forbidden');
  });

  it('cannot rule a managed control plane out when the CRD list is unreadable too', () => {
    expect(managedLookup('unreadable', false, forbidden)).toBe('forbidden');
  });

  it('treats a 404 as an answer when the CRD list is unreadable', () => {
    expect(managedLookup('unreadable', false, [{ status: 404 }])).toBe('settled');
  });

  it('waits for the CRD list before trusting a 403', () => {
    expect(managedLookup('loading', false, forbidden)).toBe('pending');
  });

  it('waits for the revisions while nothing has answered', () => {
    expect(managedLookup('present', false, [])).toBe('pending');
    expect(managedLookup('present', true, null)).toBe('settled');
  });
});

describe('controlPlaneStatus', () => {
  const READ: ControlPlaneInputs = {
    istiodFound: true,
    managedFound: false,
    namespaceLoading: false,
    namespaceUnknown: false,
    namespaceDenied: false,
    deploymentsLoading: false,
    deploymentErrors: [],
    revisions: 'settled',
  };
  const missing = { ...READ, istiodFound: false };
  const forbidden = [{ status: 403 }];

  it('reports a found istiod as settled', () => {
    expect(controlPlaneStatus(READ)).toEqual({
      loading: false,
      unknown: false,
      managedUnknown: false,
      denied: false,
    });
  });

  it('does not wait for the revision probe once istiod is found', () => {
    expect(controlPlaneStatus({ ...READ, revisions: 'pending' }).loading).toBe(false);
  });

  // Without this a GKE managed mesh flashed "No istiod" before its
  // ControlPlaneRevision arrived.
  it('waits for the revision probe when no istiod is found', () => {
    expect(controlPlaneStatus({ ...missing, revisions: 'pending' }).loading).toBe(true);
  });

  it('is loading while either Deployment lookup runs', () => {
    expect(controlPlaneStatus({ ...READ, namespaceLoading: true }).loading).toBe(true);
    expect(controlPlaneStatus({ ...READ, deploymentsLoading: true }).loading).toBe(true);
  });

  it('calls a missing control plane not found only when every lookup answered', () => {
    expect(controlPlaneStatus(missing).unknown).toBe(false);
  });

  it('cannot tell when the Deployments were denied', () => {
    const result = controlPlaneStatus({ ...missing, deploymentErrors: forbidden });
    expect(result).toMatchObject({ unknown: true, managedUnknown: false });
  });

  it('cannot tell when the cluster-wide istiod lookup was denied', () => {
    expect(
      controlPlaneStatus({ ...missing, namespaceUnknown: true, namespaceDenied: true })
    ).toMatchObject({ unknown: true, denied: true });
  });

  // A 500 hides an istiod as well as a 403 does; calling it "not found" made
  // the Overview stop before it could show the data plane.
  it('cannot tell when a Deployment lookup failed without a 403', () => {
    expect(controlPlaneStatus({ ...missing, namespaceUnknown: true })).toMatchObject({
      unknown: true,
      denied: false,
    });
    expect(controlPlaneStatus({ ...missing, deploymentErrors: [{ status: 500 }] })).toMatchObject({
      unknown: true,
      denied: false,
      managedUnknown: false,
    });
  });

  it('reads a 404 as an answer', () => {
    expect(controlPlaneStatus({ ...missing, deploymentErrors: [{ status: 404 }] }).unknown).toBe(
      false
    );
  });

  it('names the revision probe when only it was denied', () => {
    const result = controlPlaneStatus({ ...missing, revisions: 'forbidden' });
    expect(result).toMatchObject({ unknown: true, managedUnknown: true });
  });

  it('does not blame the revision probe when the Deployments were denied too', () => {
    const result = controlPlaneStatus({
      ...missing,
      deploymentErrors: forbidden,
      revisions: 'forbidden',
    });
    expect(result.managedUnknown).toBe(false);
  });

  it('accepts a managed control plane even where Deployments were denied', () => {
    const result = controlPlaneStatus({
      ...missing,
      managedFound: true,
      deploymentErrors: forbidden,
    });
    expect(result.unknown).toBe(false);
  });
});

describe('istiodVersion', () => {
  const withImage = (image?: string) => [
    { jsonData: { spec: { template: { spec: { containers: [{ image }] } } } } },
  ];

  it.each([
    ['docker.io/istio/pilot:1.30.1', '1.30.1'],
    ['gcr.io/istio-release/pilot:1.30.1-distroless', '1.30.1-distroless'],
    ['registry.local:5000/istio/pilot:1.30.1', '1.30.1'],
    ['docker.io/istio/pilot:1.30.1@sha256:abc123', '1.30.1'],
  ])('reads the tag of %s', (image, tag) => {
    expect(istiodVersion(withImage(image))).toBe(tag);
  });

  // These used to show part of the digest, or the image path, as the version.
  it.each([
    'docker.io/istio/pilot@sha256:abc123',
    'registry.local:5000/istio/pilot',
    'istio/pilot',
    'istio/pilot:',
  ])('has no version for untagged %s', image => {
    expect(istiodVersion(withImage(image))).toBeUndefined();
  });

  it('has no version without an istiod or an image', () => {
    expect(istiodVersion([])).toBeUndefined();
    expect(istiodVersion(withImage(undefined))).toBeUndefined();
  });
});
