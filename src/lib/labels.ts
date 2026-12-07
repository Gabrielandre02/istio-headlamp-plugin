/** Istio label and annotation keys used across the plugin. */

export const DATAPLANE_MODE = 'istio.io/dataplane-mode';
/**
 * Set by Istio on a pod it enrolled in ambient mode: the actual state, where
 * the dataplane-mode label is only the intent.
 * @see https://istio.io/latest/docs/reference/config/annotations/
 */
export const AMBIENT_REDIRECTION = 'ambient.istio.io/redirection';
export const SIDECAR_INJECTION = 'istio-injection';
export const REVISION = 'istio.io/rev';
/** Set as either a label or an annotation; `podMeshState` checks both. */
export const SIDECAR_INJECT_ANNOTATION = 'sidecar.istio.io/inject';

export const USE_WAYPOINT = 'istio.io/use-waypoint';
export const USE_WAYPOINT_NAMESPACE = 'istio.io/use-waypoint-namespace';
export const WAYPOINT_FOR = 'istio.io/waypoint-for';
/** A field selector no object matches, for a list a hook must make but does not need. */
export const NO_OBJECT = 'metadata.name=-';
/** Binds a waypoint's inbound traffic to another listener (pilot/pkg/serviceregistry/ambient/waypoints.go). */
export const WAYPOINT_INBOUND_BINDING = 'ambient.istio.io/waypoint-inbound-binding';

export const WAYPOINT_GATEWAY_CLASS = 'istio-waypoint';

export const PART_OF = 'app.kubernetes.io/part-of';
export const APP_NAME = 'app.kubernetes.io/name';
export const GATEWAY_MANAGED = 'gateway.istio.io/managed';
export const GATEWAY_CLASS_NAME = 'gateway.networking.k8s.io/gateway-class-name';

export const PROXY_CONTAINER = 'istio-proxy';
export const ISTIO_SYSTEM_NAMESPACE = 'istio-system';
export const KUBE_SYSTEM_NAMESPACE = 'kube-system';
