import { InjectorState, namespaceInjectors } from '../lib/injectionParse';

export const expr = (key: string, operator: string, values?: string[]) => ({
  key,
  operator,
  values,
});

/**
 * The webhooks of an Istio 1.30 default install with a `default` revision tag,
 * as read from a kind cluster. `istioctl tag set default` deactivates the
 * install's own webhooks with a never-matching selector and the tag's
 * configuration does the injecting.
 */
const neverMatch = { matchLabels: { 'istio.io/deactivated': 'never-match' } };
export const installWebhooks = {
  metadata: { name: 'istio-sidecar-injector' },
  webhooks: [
    { name: 'rev.namespace.sidecar-injector.istio.io', namespaceSelector: neverMatch },
    { name: 'rev.object.sidecar-injector.istio.io', namespaceSelector: neverMatch },
    { name: 'namespace.sidecar-injector.istio.io', namespaceSelector: neverMatch },
    { name: 'object.sidecar-injector.istio.io', namespaceSelector: neverMatch },
  ],
};
export const defaultTag = {
  metadata: { name: 'istio-revision-tag-default' },
  webhooks: [
    {
      name: 'rev.namespace.sidecar-injector.istio.io',
      namespaceSelector: {
        matchExpressions: [
          expr('istio.io/rev', 'In', ['default']),
          expr('istio-injection', 'DoesNotExist'),
        ],
      },
    },
    {
      name: 'rev.object.sidecar-injector.istio.io',
      namespaceSelector: {
        matchExpressions: [
          expr('istio.io/rev', 'DoesNotExist'),
          expr('istio-injection', 'DoesNotExist'),
        ],
      },
    },
    {
      name: 'namespace.sidecar-injector.istio.io',
      namespaceSelector: { matchExpressions: [expr('istio-injection', 'In', ['enabled'])] },
    },
    {
      name: 'object.sidecar-injector.istio.io',
      namespaceSelector: {
        matchExpressions: [
          expr('istio-injection', 'DoesNotExist'),
          expr('istio.io/rev', 'DoesNotExist'),
        ],
      },
    },
  ],
};
export const unrelated = {
  metadata: { name: 'cert-manager-webhook' },
  webhooks: [{ name: 'webhook.cert-manager.io' }],
};

export const withDefaultTag: InjectorState = {
  loading: false,
  injectors: namespaceInjectors([{ jsonData: installWebhooks }, { jsonData: defaultTag }]),
};
/** The same cluster after `istioctl tag remove default`. */
export const withoutDefaultTag: InjectorState = {
  loading: false,
  injectors: namespaceInjectors([{ jsonData: installWebhooks }, { jsonData: unrelated }]),
};
/** Listing MutatingWebhookConfigurations was refused. */
export const unreadable: InjectorState = { loading: false, injectors: [], unreadable: true };
