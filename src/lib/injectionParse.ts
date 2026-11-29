/**
 * Whether an Istio sidecar injector would select a namespace, read from the
 * MutatingWebhookConfigurations Istio installs. Pure: no React or Headlamp.
 *
 * Namespace labels alone cannot answer this. `istio.io/rev=default` is selected
 * only while the unrevisioned install or a `default` revision tag has an active
 * webhook, and a revision-only install with no `default` tag selects nothing.
 * The webhooks' own namespace selectors are the authority.
 */

export interface LabelSelectorRequirement {
  key: string;
  operator: string;
  values?: string[];
}

export interface LabelSelector {
  matchLabels?: Record<string, string>;
  matchExpressions?: LabelSelectorRequirement[];
}

/** Kubernetes label selector semantics; an absent selector matches everything. */
export function selectorMatches(
  selector: LabelSelector | null | undefined,
  labels: Record<string, string> | null | undefined
): boolean {
  if (!selector) return true;
  const own = labels ?? {};
  const has = (key: string) => Object.prototype.hasOwnProperty.call(own, key);

  const labelsMatch = Object.entries(selector.matchLabels ?? {}).every(
    ([key, value]) => has(key) && own[key] === value
  );
  return (
    labelsMatch &&
    (selector.matchExpressions ?? []).every(({ key, operator, values = [] }) => {
      switch (operator) {
        case 'In':
          return has(key) && values.includes(own[key]);
        case 'NotIn':
          return !has(key) || !values.includes(own[key]);
        case 'Exists':
          return has(key);
        case 'DoesNotExist':
          return !has(key);
        default:
          // The API server rejects other operators; match nothing rather than guess.
          return false;
      }
    })
  );
}

/**
 * The webhooks that inject a whole namespace: `namespace.` for
 * `istio-injection=enabled`, `rev.namespace.` for `istio.io/rev`, and the single
 * `sidecar-injector.istio.io` of older releases. The `object.` webhooks act on
 * pods that opt in by their own label, which says nothing about the namespace.
 */
const NAMESPACE_INJECTOR = /^(?:(?:rev\.)?namespace\.)?sidecar-injector\.istio\.io$/;

export interface NamespaceInjector {
  /** The cluster the webhook configuration was read from. */
  cluster?: string;
  configuration: string;
  webhook: string;
  namespaceSelector?: LabelSelector | null;
}

export function namespaceInjectors(
  configurations: { cluster?: string; jsonData?: any }[] | null | undefined
): NamespaceInjector[] {
  return (configurations ?? []).flatMap(configuration =>
    ((configuration.jsonData?.webhooks ?? []) as any[])
      .filter(webhook => NAMESPACE_INJECTOR.test(webhook?.name ?? ''))
      .map(webhook => ({
        cluster: configuration.cluster,
        configuration: configuration.jsonData?.metadata?.name ?? '',
        webhook: webhook.name,
        namespaceSelector: webhook.namespaceSelector,
      }))
  );
}

export interface InjectorState {
  /** The webhook list has not answered yet. */
  loading: boolean;
  injectors: NamespaceInjector[];
}

/**
 * - `unchecked`: no webhook data yet, so the labels are all there is.
 * - `unverified`: no Istio injector could be read for this cluster, usually
 *   because listing MutatingWebhookConfigurations is not permitted.
 * - `selected` / `not-selected`: an injector does or does not select the labels.
 */
export type InjectionCheck = 'unchecked' | 'unverified' | 'selected' | 'not-selected';

export function injectionCheck(
  labels: Record<string, string> | null | undefined,
  cluster: string | undefined,
  state: InjectorState | null | undefined
): InjectionCheck {
  if (!state || state.loading) return 'unchecked';
  const here = state.injectors.filter(injector => injector.cluster === cluster);
  // A cluster always has Istio's webhooks when it injects at all, deactivated
  // ones included, so finding none means they could not be read.
  if (here.length === 0) return 'unverified';
  return here.some(injector => selectorMatches(injector.namespaceSelector, labels))
    ? 'selected'
    : 'not-selected';
}
