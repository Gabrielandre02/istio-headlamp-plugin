/**
 * Whether an Istio sidecar injector would select a namespace, read from the
 * MutatingWebhookConfigurations Istio installs. Pure: no React or Headlamp.
 *
 * Namespace labels alone cannot answer this. `istio.io/rev=default` is selected
 * only while the unrevisioned install or a `default` revision tag has an active
 * webhook, and a revision-only install with no `default` tag selects nothing.
 * The webhooks' own namespace selectors are the authority.
 */

import { isRunningIstiod } from './controlPlaneParse';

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
  /**
   * Which Pods the webhook is called for. The chart's skips Pods labelled
   * `sidecar.istio.io/inject=false` (`OPT_OUT_SELECTOR`); absent calls it for every Pod.
   */
  objectSelector?: LabelSelector | null;
  /**
   * The Service the API server calls (`clientConfig.service`, its `port`
   * defaulting to 443); absent for a `url` webhook.
   */
  service?: { namespace: string; name: string; port: number };
  /** `Fail` (the default) rejects the Pod when the call fails; `Ignore` skips the webhook. */
  failurePolicy?: string;
  /** Whether a running istiod is behind `service`; see `injectorsWithBackends`. */
  serving?: InjectorServing;
  /** The istiod Deployments behind `service`, `namespace/name`, when every one is scaled to zero. */
  stoppedIstiods?: string[];
}

/**
 * - `served`: a running istiod (`isRunningIstiod`), or a ready endpoint, is
 *   behind the Service.
 * - `stopped`: every istiod Deployment behind it is scaled to zero and the
 *   Service has no endpoint left, so the call fails.
 * - `unknown`: cannot be told from what is installed (a `url` webhook, a
 *   Service without a selector, istiod Deployment or the webhook's port,
 *   endpoints none of which is ready), and the verdict stays as the
 *   selectors give it.
 * - `pending`: a list it needs has not answered yet.
 * - `unreadable`: a list it needs failed for the Service's cluster and
 *   namespace, usually 403.
 */
export type InjectorServing = 'served' | 'stopped' | 'unknown' | 'pending' | 'unreadable';

/** The `objectSelector` the istiod chart gives its namespace injectors. */
const OPT_OUT_KEY = 'sidecar.istio.io/inject';

export function namespaceInjectors(
  configurations: { cluster?: string; jsonData?: any }[] | null | undefined
): NamespaceInjector[] {
  return (configurations ?? []).flatMap(configuration =>
    ((configuration.jsonData?.webhooks ?? []) as any[])
      .filter(webhook => NAMESPACE_INJECTOR.test(webhook?.name ?? ''))
      .map(webhook => {
        const service = webhook.clientConfig?.service;
        return {
          cluster: configuration.cluster,
          configuration: configuration.jsonData?.metadata?.name ?? '',
          webhook: webhook.name,
          namespaceSelector: webhook.namespaceSelector,
          ...(webhook.objectSelector ? { objectSelector: webhook.objectSelector } : {}),
          ...(service?.namespace && service?.name
            ? {
                service: {
                  namespace: service.namespace,
                  name: service.name,
                  port: typeof service.port === 'number' ? service.port : 443,
                },
              }
            : {}),
          ...(webhook.failurePolicy ? { failurePolicy: webhook.failurePolicy } : {}),
        };
      })
  );
}

interface BackendObject {
  cluster?: string;
  metadata: { name: string; namespace?: string; labels?: Record<string, string> };
  jsonData?: any;
}

/**
 * A list read from the injectors' Service namespaces: `null` until it
 * answers, then what came back and the scopes (cluster, namespace) that
 * failed. A failure without a scope covers every one. `answeredClusters`,
 * when given, are the clusters that answered: one still on its way is
 * pending although another already answered.
 */
export type BackendList = {
  items: BackendObject[];
  failures: { cluster?: string; namespace?: string }[];
  answeredClusters?: string[];
} | null;

/**
 * A backend `useList()` result as `injectorsWithBackends` reads it: `null`
 * while the list is still loading, then what came back and where it failed. A
 * namespace the cluster settings leave out (`hidden`) counts as failed, so its
 * injector reads `unreadable` rather than as having no Service. A cluster
 * Headlamp sent no list to (`unsent`) has answered with nothing.
 */
export function backendListOf(
  query: {
    items: unknown[] | null;
    error?: unknown;
    errors?: unknown[] | null;
    clusterResults?: Record<string, unknown> | null;
  },
  list: { state: string; notRequested: string[] },
  hidden: Array<{ cluster?: string; namespace: string }>
): BackendList {
  if (list.state === 'loading') return null;
  // Headlamp keeps a result per cluster once it answers; the items of one
  // cluster arrive while another is still on its way.
  const answered = query.clusterResults
    ? [...new Set([...Object.keys(query.clusterResults), ...list.notRequested])].sort()
    : undefined;
  return {
    items: (query.items ?? []) as BackendObject[],
    failures: [...backendFailures([query.error, ...(query.errors ?? [])]), ...hidden],
    ...(answered ? { answeredClusters: answered } : {}),
  };
}

/** The label EndpointSlices carry for the Service they belong to. */
const SERVICE_NAME_LABEL = 'kubernetes.io/service-name';

/**
 * Marks each injector with whether a running istiod is behind its Service
 * (`serving`). The istiod chart's Service selects istiod Pods by label
 * (`istio: pilot`, or `istio.io/rev` for a revision), so the Deployments
 * whose Pod template matches the Service's selector are the ones behind it.
 * Other Pods can carry the same labels, so the Service's EndpointSlices
 * have the last word: `stopped` only when there are such Deployments, every
 * one is scaled to zero with no Pods left, and no endpoint is left for the
 * Service port the webhook calls either. Slices for its other ports (xDS,
 * monitoring) say nothing about that one.
 * Each injector is judged from its own cluster and namespace, so a list
 * that failed elsewhere does not hide the answer.
 */
export function injectorsWithBackends(
  injectors: NamespaceInjector[],
  services: BackendList,
  deployments: BackendList,
  endpointSlices: BackendList
): NamespaceInjector[] {
  return injectors.map(injector => {
    const { service } = injector;
    if (!service) return { ...injector, serving: 'unknown' };
    const here = (o: BackendObject) =>
      o.cluster === injector.cluster && o.metadata.namespace === service.namespace;
    // `pending` or `unreadable` when the list cannot answer for this Service.
    const unanswered = (list: BackendList): InjectorServing | undefined => {
      if (!list) return 'pending';
      const failed = list.failures.some(
        f =>
          (!f.cluster || f.cluster === injector.cluster) &&
          (!f.namespace || f.namespace === service.namespace)
      );
      if (failed) return 'unreadable';
      return list.answeredClusters &&
        injector.cluster !== undefined &&
        !list.answeredClusters.includes(injector.cluster)
        ? 'pending'
        : undefined;
    };
    const judged = (serving: InjectorServing): NamespaceInjector => ({ ...injector, serving });

    const servicesUnanswered = unanswered(services);
    if (servicesUnanswered) return judged(servicesUnanswered);
    const svc = services!.items.find(s => here(s) && s.metadata.name === service.name);
    const selector: Record<string, string> | undefined = svc?.jsonData?.spec?.selector;
    if (!selector || Object.keys(selector).length === 0) return judged('unknown');

    const deploymentsUnanswered = unanswered(deployments);
    if (deploymentsUnanswered) return judged(deploymentsUnanswered);
    const behind = deployments!.items.filter(
      d =>
        here(d) &&
        selectorMatches({ matchLabels: selector }, d.jsonData?.spec?.template?.metadata?.labels)
    );
    if (behind.length === 0) return judged('unknown');
    if (behind.some(isRunningIstiod)) return judged('served');

    // An EndpointSlice names a Service port by its name, `""` for a lone
    // unnamed one. Without that port the API server cannot resolve the call
    // at all, a misconfiguration this does not try to word.
    const port = ((svc!.jsonData?.spec?.ports ?? []) as { name?: string; port?: number }[]).find(
      p => p?.port === service.port
    );
    if (!port) return judged('unknown');
    const slicesUnanswered = unanswered(endpointSlices);
    if (slicesUnanswered) return judged(slicesUnanswered);
    const endpoints = endpointSlices!.items
      .filter(
        s =>
          here(s) &&
          s.metadata.labels?.[SERVICE_NAME_LABEL] === service.name &&
          ((s.jsonData?.ports ?? []) as { name?: string }[]).some(
            p => (p?.name ?? '') === (port.name ?? '')
          )
      )
      .flatMap(s => (s.jsonData?.endpoints ?? []) as { conditions?: { ready?: boolean } }[]);
    // A Pod outside these Deployments answers the call. Endpoints that are
    // all unready may still become ready, so neither way is claimed.
    if (endpoints.some(e => e?.conditions?.ready !== false)) return judged('served');
    if (endpoints.length > 0) return judged('unknown');
    return {
      ...injector,
      serving: 'stopped',
      stoppedIstiods: behind.map(d => `${service.namespace}/${d.metadata.name}`).sort(),
    };
  });
}

/**
 * The failed scopes of a `useList()` result, from its errors, which Headlamp
 * tags with the cluster and namespace they came from.
 */
export function backendFailures(errors: unknown[]): { cluster?: string; namespace?: string }[] {
  return (errors.filter(Boolean) as { cluster?: string; namespace?: string }[]).map(error => ({
    ...(error.cluster ? { cluster: error.cluster } : {}),
    ...(error.namespace ? { namespace: error.namespace } : {}),
  }));
}

/**
 * The namespaces the injectors' Services live in, sorted: where the Services
 * and Deployments behind them are listed.
 */
export function injectorServiceNamespaces(injectors: NamespaceInjector[]): string[] {
  return [
    ...new Set(injectors.map(injector => injector.service?.namespace ?? '').filter(Boolean)),
  ].sort();
}

export interface InjectorState {
  /** The webhook list has not answered yet. */
  loading: boolean;
  injectors: NamespaceInjector[];
  /** Clusters whose webhook list failed (403, 5xx). */
  unreadableClusters?: string[];
  /** A failure that names no cluster, so no cluster's list can be trusted. */
  unreadable?: boolean;
}

/**
 * Which clusters' webhook lists failed, from a `useList()` result's errors.
 * A 404 cannot happen for this core API and is ignored like elsewhere.
 */
export function failedClusters(errors: unknown[]): { clusters: string[]; unattributed: boolean } {
  const failed = errors.filter(error => error && (error as { status?: number }).status !== 404) as {
    cluster?: string;
  }[];
  return {
    clusters: [...new Set(failed.map(error => error.cluster).filter((c): c is string => !!c))],
    unattributed: failed.some(error => !error.cluster),
  };
}

/**
 * - `unchecked`: no webhook data yet, so the labels are all there is.
 * - `unverified`: this cluster's webhooks could not be read, usually because
 *   listing MutatingWebhookConfigurations is not permitted.
 * - `selected` / `not-selected`: an injector does or does not select the
 *   labels. A list that answered with no Istio injector at all is
 *   `not-selected`: nothing there will inject.
 * - `stopped`: an injector that selects the labels has only istiods scaled to
 *   zero behind it and fails closed (`failurePolicy: Fail`), so the API
 *   server rejects the new Pods it is called for. The API server calls every
 *   webhook that selects the namespace, so one such injector is enough.
 * - `skipped`: every injector that selects the labels is stopped and fails
 *   open (`failurePolicy: Ignore`), so new Pods start without a sidecar.
 */
export type InjectionCheck =
  | 'unchecked'
  | 'unverified'
  | 'selected'
  | 'not-selected'
  | 'stopped'
  | 'skipped';

/** The injectors of this cluster that select the labels. */
export function selectingInjectors(
  labels: Record<string, string> | null | undefined,
  cluster: string | undefined,
  state: InjectorState | null | undefined
): NamespaceInjector[] {
  return (state?.injectors ?? []).filter(
    injector => injector.cluster === cluster && selectorMatches(injector.namespaceSelector, labels)
  );
}

/** A selecting injector whose call fails and rejects the Pods it is called for. */
export function rejectsPods(injector: NamespaceInjector): boolean {
  return injector.serving === 'stopped' && injector.failurePolicy !== 'Ignore';
}

/**
 * Which new Pods the rejecting injectors are called for, from their
 * `objectSelector`: `all`, or the union of every Pod not labelled
 * `sidecar.istio.io/inject=false` (`optOut`, the chart's selector) and the
 * Pods the other selectors match, written as `kubectl` writes them.
 */
export type RejectedPods = 'all' | { optOut: boolean; selectors: string[] };

export function rejectedPods(injectors: NamespaceInjector[]): RejectedPods {
  const selectors = injectors.map(injector => injector.objectSelector);
  if (selectors.some(isEmptySelector)) return 'all';
  return {
    optOut: selectors.some(isOptOutSelector),
    selectors: [
      ...new Set(
        selectors
          .filter(selector => !isOptOutSelector(selector))
          .map(selector => selectorText(selector!))
      ),
    ],
  };
}

function isEmptySelector(selector: LabelSelector | null | undefined): boolean {
  return (
    !selector ||
    (Object.keys(selector.matchLabels ?? {}).length === 0 &&
      (selector.matchExpressions ?? []).length === 0)
  );
}

/** The chart's: every Pod but those labelled `sidecar.istio.io/inject=false`. */
function isOptOutSelector(selector: LabelSelector | null | undefined): boolean {
  const expressions = selector?.matchExpressions ?? [];
  return (
    Object.keys(selector?.matchLabels ?? {}).length === 0 &&
    expressions.length === 1 &&
    expressions[0].key === OPT_OUT_KEY &&
    expressions[0].operator === 'NotIn' &&
    (expressions[0].values ?? []).length === 1 &&
    expressions[0].values![0] === 'false'
  );
}

/** A label selector as `kubectl` writes it: `a=b, c in (d,e), !f`. */
export function selectorText(selector: LabelSelector): string {
  return [
    ...Object.entries(selector.matchLabels ?? {}).map(([key, value]) => `${key}=${value}`),
    ...(selector.matchExpressions ?? []).map(({ key, operator, values = [] }) => {
      switch (operator) {
        case 'In':
          return `${key} in (${values.join(',')})`;
        case 'NotIn':
          return `${key} notin (${values.join(',')})`;
        case 'Exists':
          return key;
        case 'DoesNotExist':
          return `!${key}`;
        default:
          return `${key} ${operator} (${values.join(',')})`;
      }
    }),
  ].join(', ');
}

/**
 * Whether the injectors called for a Pod leave its fate open because the
 * istiod behind one could not be read (`unreadable`): one that fails closed
 * may reject the Pod, and one that fails open matters only when no other
 * is left to inject it. A check still `pending` keeps the selectors' verdict.
 */
export function injectorsUnconfirmed(injectors: NamespaceInjector[]): boolean {
  const unreadable = injectors.filter(injector => injector.serving === 'unreadable');
  if (unreadable.some(injector => injector.failurePolicy !== 'Ignore')) return true;
  return (
    unreadable.length > 0 &&
    injectors.every(injector => injector.serving === 'stopped' || injector.serving === 'unreadable')
  );
}

/**
 * What the selecting injectors do to a new Pod with these labels, where
 * their `objectSelector` or a stopped istiod decides it:
 * - `rejected`: a stopped injector that fails closed is called for it.
 * - `unchecked`: none of those, but the istiod behind one called for it
 *   could not be read (`injectorsUnconfirmed`).
 * - `uninjected`: every injector called for it is stopped and fails open.
 * - `not-called`: injectors select the namespace, but no `objectSelector`
 *   matches the Pod, so it starts without a sidecar.
 * Undefined when an injector that works, or is still being checked, is
 * called for it, or when no injector of its cluster selects the namespace
 * or the list is loading.
 */
export type PodInjection = 'rejected' | 'unchecked' | 'uninjected' | 'not-called';

export function podInjection(
  namespaceLabels: Record<string, string> | null | undefined,
  podLabels: Record<string, string> | null | undefined,
  cluster: string | undefined,
  state: InjectorState | null | undefined
): PodInjection | undefined {
  if (!state || state.loading) return undefined;
  const selecting = selectingInjectors(namespaceLabels, cluster, state);
  const called = selecting.filter(injector => selectorMatches(injector.objectSelector, podLabels));
  if (called.some(rejectsPods)) return 'rejected';
  if (injectorsUnconfirmed(called)) return 'unchecked';
  if (called.some(injector => injector.serving !== 'stopped')) return undefined;
  if (called.length > 0) return 'uninjected';
  return selecting.length > 0 ? 'not-called' : undefined;
}

/**
 * The namespace's verdict, for new Pods in general: the injectors'
 * `objectSelector` is not applied, since it depends on each Pod's labels;
 * `rejectedPods` says which Pods a `stopped` verdict holds for.
 */
export function injectionCheck(
  labels: Record<string, string> | null | undefined,
  cluster: string | undefined,
  state: InjectorState | null | undefined
): InjectionCheck {
  if (!state || state.loading) return 'unchecked';
  const selecting = selectingInjectors(labels, cluster, state);
  if (selecting.some(rejectsPods)) return 'stopped';
  if (selecting.length > 0 && selecting.every(injector => injector.serving === 'stopped')) {
    return 'skipped';
  }
  if (selecting.length > 0) return 'selected';
  const failed =
    state.unreadable || (cluster !== undefined && state.unreadableClusters?.includes(cluster));
  return failed ? 'unverified' : 'not-selected';
}
