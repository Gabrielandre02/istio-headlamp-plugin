import { ListState } from './access';

/**
 * PeerAuthentication scope and effective mTLS, decided from the policies and
 * the mesh root namespace.
 *
 * Kept free of Headlamp and React imports so the rules can be tested without a
 * cluster or a browser; SecurityDetail.tsx renders the result.
 */

/**
 * How far a PeerAuthentication reaches.
 *
 * Istio reads a policy with no selector in the mesh root namespace as mesh-wide,
 * and that namespace is `meshConfig.rootNamespace` rather than `istio-system`
 * whenever an install sets one - the AKS add-on does. Empty selectors have the
 * same scope as omitted selectors; non-empty selectors in the root are ignored.
 */
export function peerAuthenticationScope(
  pa: { metadata: { namespace?: string }; selectorLabels?: Record<string, string> },
  rootNamespace: string | null
): string {
  if (rootNamespace === null) return 'Cannot determine (mesh root namespace unreadable)';
  const hasSelector = Boolean(pa.selectorLabels && Object.keys(pa.selectorLabels).length > 0);
  if (hasSelector) {
    return pa.metadata.namespace === rootNamespace
      ? 'Ignored (workload selector in root namespace)'
      : 'Selected workloads';
  }
  if (pa.metadata.namespace === rootNamespace) {
    return 'Mesh-wide (root namespace, no selector)';
  }
  return `Namespace ${pa.metadata.namespace}`;
}

/** One namespace's PeerAuthentications and how far its list can be trusted. */
export interface PolicyList<P> {
  items: P[] | null | undefined;
  state: ListState;
}

/** The root namespace's list, plus whether that namespace is really the root. */
export interface RootPolicyList<P> extends PolicyList<P> {
  /**
   * False when the mesh config could not be read, or its revisions name
   * different roots, so the root namespace is
   * a guess (the control-plane namespace) and the real one, which may hold
   * a STRICT policy, was never queried. Pass `state: 'loading'` while the
   * mesh config is still being read.
   */
  verified: boolean;
}

type Mtls = { attachmentKind?: string; mtlsMode?: string };

export type EffectiveMtls<P> =
  /** A namespace-wide policy sets the mode itself. */
  | { source: 'namespace'; policy: P }
  /** The mesh-wide policy sets it; `via` is a namespace policy that inherits it. */
  | { source: 'mesh'; policy: P; via?: P }
  /**
   * No policy sets a mode, so Istio's default (PERMISSIVE) applies. `mesh` is
   * a mesh-wide policy that exists but sets no mode either.
   */
  | { source: 'default'; via?: P; mesh?: P }
  | { source: 'loading' }
  | { source: 'unknown'; unreadable: 'namespace' | 'root' | 'root-namespace' };

/**
 * Which PeerAuthentication sets a namespace's mTLS mode: a namespace-wide
 * policy, else the mesh-wide one in the root namespace, else Istio's default.
 *
 * Only a policy with an explicit mode decides on its own. One with `UNSET` or
 * no `mtls` inherits from its parent, so a namespace policy like that still
 * needs the root namespace read. And "no policy, so PERMISSIVE" needs both
 * lists complete and the root namespace confirmed: a list that is refused,
 * failed or pending is not an empty one.
 */
export function effectiveMtls<P extends Mtls>(
  namespace: PolicyList<P>,
  root: RootPolicyList<P>
): EffectiveMtls<P> {
  const wide = (list: PolicyList<P>) =>
    (list.items ?? []).find(p => p.attachmentKind === 'namespace');
  const sets = (p: P | undefined) => Boolean(p?.mtlsMode && p.mtlsMode !== 'UNSET');

  const namespaceWide = wide(namespace);
  if (namespaceWide && sets(namespaceWide)) return { source: 'namespace', policy: namespaceWide };
  // Without a namespace-wide policy in hand, its absence has to be confirmed.
  if (!namespaceWide && namespace.state !== 'complete') {
    return namespace.state === 'loading'
      ? { source: 'loading' }
      : { source: 'unknown', unreadable: 'namespace' };
  }

  if (!root.verified) {
    // Still finding the root namespace is not the same as failing to.
    return root.state === 'loading'
      ? { source: 'loading' }
      : { source: 'unknown', unreadable: 'root-namespace' };
  }
  const meshWide = wide(root);
  if (meshWide && sets(meshWide)) return { source: 'mesh', policy: meshWide, via: namespaceWide };
  if (root.state !== 'complete') {
    return root.state === 'loading'
      ? { source: 'loading' }
      : { source: 'unknown', unreadable: 'root' };
  }
  return { source: 'default', via: namespaceWide, mesh: meshWide };
}
