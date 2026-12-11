import { K8s } from '@kinvolk/headlamp-plugin/lib';
import { useMemo } from 'react';
import { ListState } from './access';
import {
  ControlPlaneRevision,
  controlPlaneStatus,
  crdState,
  dataPlaneNamespaces,
  dataPlaneStatus,
  forbiddenDataPlaneNamespaces,
  hasRunningIstiod,
  isIstiod,
  IstiodWhere,
  ManagedControlPlane,
  managedControlPlanes,
  managedLookup,
  useControlPlaneNamespace,
} from './controlPlane';
import { isIstioCrdGroup } from './detectParse';
import { ISTIO_SYSTEM_NAMESPACE } from './labels';
import { hiddenNamespaces, limitedOnlyBySettings } from './readScope';
import { useCoveredList, useReadScope } from './useReadScope';
import { ZtunnelPresence, ztunnelPresence, ztunnelsFound } from './ztunnelPresence';

const CRD = K8s.ResourceClasses.CustomResourceDefinition;
const Deployment = K8s.ResourceClasses.Deployment;
const DaemonSet = K8s.ResourceClasses.DaemonSet;
const GatewayResource = K8s.ResourceClasses.Gateway;

const REVISION_CRD = `${ControlPlaneRevision.apiName}.mesh.cloud.google.com`;
const NO_REVISIONS: ControlPlaneRevision[] = [];

export interface IstioCrdInfo {
  /** `plural.group`, e.g. `destinationrules.networking.istio.io`. */
  key: string;
  group: string;
  plural: string;
  kind: string;
  servedVersions: string[];
}

/**
 * Which Istio CRDs this cluster actually has.
 *
 * Sidebar entries for missing CRDs are hidden rather than rendered as broken
 * pages -- Istio installs differ (EnvoyFilter-only meshes, no telemetry API,
 * Gateway API absent) and a plugin that assumes everything is installed is the
 * main way these plugins rot. With `cluster`, only that cluster's CRDs.
 */
export function useIstioCrds(cluster?: string): {
  crds: Map<string, IstioCrdInfo>;
  /**
   * How far the CRD list can be trusted: a CRD missing from `crds` is absent
   * only when `complete`, which also waits for every selected cluster.
   */
  state: ListState;
  /** Some selected cluster has not answered yet; with `partial`, besides those that failed. */
  pending: boolean;
} {
  const {
    query,
    list: { state, pending },
  } = useCoveredList(CRD, { cluster });
  const [items] = query;

  const crds = useMemo(() => {
    const map = new Map<string, IstioCrdInfo>();
    (items ?? []).forEach(crd => {
      const spec = (crd.jsonData as any)?.spec;
      const group: string = spec?.group ?? '';
      if (!isIstioCrdGroup(group)) return;
      const plural: string = spec?.names?.plural ?? '';
      map.set(`${plural}.${group}`, {
        key: `${plural}.${group}`,
        group,
        plural,
        kind: spec?.names?.kind ?? '',
        servedVersions: (spec?.versions ?? []).filter((v: any) => v.served).map((v: any) => v.name),
      });
    });
    return map;
  }, [items]);

  return { crds, state, pending };
}

/** True when the given resource class has a matching CRD installed. */
export function isCrdInstalled(
  crds: Map<string, IstioCrdInfo>,
  cls: { apiName: string; apiVersion: string | string[] }
): boolean {
  const versions = Array.isArray(cls.apiVersion) ? cls.apiVersion : [cls.apiVersion];
  return versions.some(v => crds.has(`${cls.apiName}.${v.split('/')[0]}`));
}

export interface MeshStatus {
  /** Every Gateway API Gateway, not only the waypoints. */
  gateways: any[];
  /** The namespace istiod runs in, usually `istio-system`. */
  namespace: string;
  /** istiod deployments in that namespace, usually one per revision. */
  istiod: any[];
  /** Google-managed control planes (GKE Cloud Service Mesh), which run no istiod in the cluster. */
  managed: ManagedControlPlane[];
  /** ztunnel DaemonSet; present only in ambient installs. */
  ztunnel: any | null;
  /** istio-cni DaemonSet; required by ambient, optional otherwise. */
  cni: any | null;
  /** Gateway listing could not be read, so waypoint attachment is unconfirmed. */
  gatewayUnknown: boolean;
  /** Gateway listing is still pending. */
  gatewayLoading: boolean;
  /**
   * How far the Gateway list can be trusted. Unlike `gatewayUnknown`, a
   * missing Gateway API CRD is `complete` (there are none), and a list that
   * answered for some scopes but not others is `partial`.
   */
  gatewayListState: ListState;
  /** Only the cluster settings cut the Gateway list short. */
  gatewayListBySettings: boolean;
  /** Whether the control plane is still being checked. */
  controlPlaneLoading: boolean;
  /**
   * How far the istiod Deployment list can be trusted. `loading` until it
   * answers: while Headlamp probes the apiVersions the list is null with
   * isLoading false, so `controlPlaneLoading` alone lets an empty `istiod`
   * through, which reads as an unknown version.
   */
  istiodListState: ListState;
  /**
   * A missing control plane could not be confirmed because a Deployment
   * lookup failed or ControlPlaneRevision access was denied.
   */
  controlPlaneUnknown: boolean;
  /** A Deployment lookup was refused with a 403, rather than only failing. */
  controlPlaneDenied: boolean;
  /**
   * Only the cluster settings kept a running istiod from being found; an
   * istiod listed is then scaled to zero and says nothing of the one serving
   * the mesh, so the control plane is unknown.
   */
  istiodHidden: boolean;
  /** Cluster settings limited the istiod lookup, so `istiod` holds only the listed ones. */
  istiodListLimited: boolean;
  /** How far the namespace istiod runs in is known (`istiodWhere`). */
  istiodWhere: IstiodWhere;
  /** Other namespaces a running istiod was found in. */
  istiodElsewhere: string[];
  /** The Deployments were readable; only ControlPlaneRevision access was denied. */
  managedUnknown: boolean;
  /** Namespaces where a namespaced control-plane query was forbidden. */
  controlPlaneForbiddenNamespaces: string[];
  /** True when a ztunnel DaemonSet was found; this does not imply it is healthy. */
  ambientEnabled: boolean;
  /**
   * A missing ztunnel could not be confirmed: DaemonSet listing failed, or
   * the namespace istiod runs in was not found, so the one ztunnel sits in
   * may not have been searched.
   */
  ztunnelUnknown: boolean;
  /** A missing istio-cni DaemonSet could not be confirmed, for the same reasons. */
  cniUnknown: boolean;
  /** The namespaces ztunnel and istio-cni were looked for in. */
  dataPlaneNamespaces: string[];
  /** The control-plane namespace was not found, so only the fallback namespaces were searched. */
  dataPlaneNamespaceUnconfirmed: boolean;
  /** Listing DaemonSets failed in at least one of `dataPlaneNamespaces`. */
  dataPlaneListFailed: boolean;
  /** Namespaces where this account could not list DaemonSets. */
  dataPlaneForbiddenNamespaces: string[];
  /** The control-plane namespace was not found because cluster settings limited the lookup. */
  dataPlaneIstiodHidden: boolean;
  /** Of `dataPlaneNamespaces`, those that cluster settings leave out. */
  dataPlaneHiddenNamespaces: string[];
  /** Whether DaemonSet queries, or the namespace they need, are still pending. */
  dataPlaneLoading: boolean;
  loading: boolean;
}

/**
 * Control-plane and data-plane status, read from the workloads Istio installs.
 *
 * Deliberately derived from Deployments/DaemonSets rather than from istiod's
 * debug endpoints: those need port-forwarding and elevated RBAC, which most
 * Headlamp users viewing a production cluster will not have.
 *
 * With `cluster`, only that cluster is read: a ztunnel or waypoint in another
 * selected cluster belongs to another mesh.
 */
export function useMeshStatus(cluster?: string): MeshStatus {
  const controlPlane = useControlPlaneNamespace(cluster);
  const readScope = useReadScope();
  // Keyed by value: the list is rebuilt whenever the lookup refreshes.
  const istiodNamespacesKey = controlPlane.istiodNamespaces.join(',');
  const dataPlane = useMemo(
    () =>
      dataPlaneNamespaces(
        controlPlane.namespace,
        istiodNamespacesKey ? istiodNamespacesKey.split(',') : []
      ),
    [controlPlane.namespace, istiodNamespacesKey]
  );
  const { query: deploymentQuery, list: istiodList } = useCoveredList(Deployment, {
    namespace: controlPlane.namespace,
    cluster,
  });
  const [deployments] = deploymentQuery;
  const deploymentErrors = deploymentQuery.errors;
  // One namespace of the three can be forbidden while the others answer. The
  // tuple's error then holds only the first failure; `errors` names each
  // namespace that failed.
  const { query: daemonSetQuery, list: daemonSetList } = useCoveredList(DaemonSet, {
    namespace: dataPlane,
    cluster,
  });
  const [daemonSets] = daemonSetQuery;
  const daemonSetErrors = daemonSetQuery.errors;
  const { query: revisionQuery, list: revisionList } = useCoveredList(ControlPlaneRevision, {
    namespace: ISTIO_SYSTEM_NAMESPACE,
    cluster,
  });
  // A failed probe hands back a new empty array on every render, which would
  // defeat the memo below on every cluster that is not GKE.
  const revisions = revisionQuery.items?.length ? revisionQuery.items : NO_REVISIONS;
  // Shares react-query's cache with useIstioCrds.
  const [crds, crdError] = useCoveredList(CRD, { cluster }).query;
  const revisionCrd = crdState(crds, crdError, REVISION_CRD);
  // While Headlamp probes the apiVersions, the list is null with isLoading
  // false; calling that "not managed" flashed the "No istiod" warning. The
  // list state also waits for every selected cluster.
  const lookup = managedLookup(revisionCrd, revisionList.state !== 'loading', revisionQuery.errors);
  const { query: gatewayQuery, list: gatewayList } = useCoveredList(GatewayResource, { cluster });
  const [gateways, gatewayError] = gatewayQuery;
  const gatewayListState = gatewayList.state;
  const gatewayListBySettings = limitedOnlyBySettings(gatewayList);
  const istiodListState = istiodList.state;
  const daemonSetListState = daemonSetList.state;

  // Headlamp drops these from the DaemonSet list, which still answers in full.
  // Keyed by value: the hidden namespaces are worked out anew on every render.
  const hiddenKey = hiddenNamespaces(
    dataPlane,
    cluster ? [cluster] : readScope.clusters,
    readScope.limitFor
  ).join(',');

  return useMemo(() => {
    const istiod = (deployments ?? []).filter(isIstiod);
    const managed = managedControlPlanes(revisions.map(r => r.jsonData));
    const controlPlaneState = controlPlaneStatus({
      istiodFound: istiod.length > 0,
      managedFound: managed.length > 0,
      namespaceLoading: controlPlane.loading,
      namespaceUnknown: controlPlane.unknown,
      namespaceKnown: controlPlane.known,
      runningIstiodFound: hasRunningIstiod(istiod),
      namespaceDenied: controlPlane.denied,
      deploymentsLoading: deploymentQuery.isLoading || istiodListState === 'loading',
      deploymentErrors,
      revisions: lookup,
    });
    const ztunnel = (daemonSets ?? []).find(d => d.metadata.name.includes('ztunnel')) ?? null;
    const cni = (daemonSets ?? []).find(d => d.metadata.name.includes('istio-cni')) ?? null;
    const dataPlaneState = dataPlaneStatus({
      discovery: controlPlane.discovery,
      runningIstiodFound: hasRunningIstiod(istiod),
      istiodList: istiodListState,
      // While Headlamp probes the apiVersion the list is null with isLoading
      // false, which read as "no ztunnel" and flashed "not ambient".
      daemonSetsLoading: daemonSetQuery.isLoading || daemonSetListState === 'loading',
      daemonSetErrors,
      ztunnelFound: Boolean(ztunnel),
      cniFound: Boolean(cni),
      istiodHidden: controlPlane.istiodHidden,
      hiddenNamespaces: hiddenKey ? hiddenKey.split(',') : [],
    });

    return {
      namespace: controlPlane.namespace,
      istiod,
      managed,
      controlPlaneLoading: controlPlaneState.loading,
      istiodListState,
      controlPlaneUnknown: controlPlaneState.unknown,
      controlPlaneDenied: controlPlaneState.denied,
      istiodHidden: controlPlane.istiodHidden,
      istiodListLimited: controlPlane.limitedBySettings,
      istiodWhere: controlPlane.where,
      istiodElsewhere: controlPlane.runningNamespaces.filter(ns => ns !== controlPlane.namespace),
      managedUnknown: controlPlaneState.managedUnknown,
      controlPlaneForbiddenNamespaces: [
        ...new Set([
          ...controlPlane.forbiddenNamespaces,
          ...forbiddenDataPlaneNamespaces(deploymentErrors),
        ]),
      ],
      ztunnel,
      cni,
      gateways: gateways ?? [],
      gatewayUnknown: Boolean(gatewayError),
      gatewayLoading: gatewayListState === 'loading',
      gatewayListState,
      gatewayListBySettings,
      ambientEnabled: Boolean(ztunnel),
      ztunnelUnknown: dataPlaneState.ztunnelUnknown,
      cniUnknown: dataPlaneState.cniUnknown,
      dataPlaneNamespaces: dataPlane,
      dataPlaneNamespaceUnconfirmed: dataPlaneState.namespaceUnconfirmed,
      dataPlaneListFailed: dataPlaneState.listFailed,
      dataPlaneForbiddenNamespaces: forbiddenDataPlaneNamespaces(daemonSetErrors),
      dataPlaneIstiodHidden: dataPlaneState.istiodHidden,
      dataPlaneHiddenNamespaces: dataPlaneState.hiddenNamespaces,
      dataPlaneLoading: dataPlaneState.loading,
      loading:
        controlPlane.loading ||
        deploymentQuery.isLoading ||
        istiodListState === 'loading' ||
        dataPlaneState.loading,
    };
  }, [
    controlPlane,
    dataPlane,
    deploymentQuery.isLoading,
    deploymentErrors,
    deployments,
    revisions,
    lookup,
    daemonSetQuery.isLoading,
    daemonSetListState,
    daemonSets,
    daemonSetErrors,
    gateways,
    gatewayError,
    gatewayQuery.isLoading,
    gatewayListState,
    gatewayListBySettings,
    istiodListState,
    hiddenKey,
  ]);
}

/**
 * Whether a ztunnel runs in the cluster, as the Pod Mesh badge needs it.
 * Removing ztunnel leaves a Pod's redirection in place, and its chart can
 * install it in any namespace, so only this badge lists DaemonSets across the
 * cluster to tell that none runs. Every other page keeps the narrower search
 * of {@link useMeshStatus}. Components read it through
 * `useSharedZtunnelPresence`, which runs this once per cluster.
 */
export function useZtunnelPresence(cluster?: string): ZtunnelPresence {
  const status = useMeshStatus(cluster);
  const { query, list } = useCoveredList(DaemonSet, cluster ? { cluster } : undefined);
  const [all] = query;
  return useMemo(
    () =>
      ztunnelPresence({
        found: ztunnelsFound(status.ztunnel as any, all as any, list.state === 'complete'),
        clusterWide: list.state,
        loading: status.dataPlaneLoading,
      }),
    [status.ztunnel, status.dataPlaneLoading, all, list.state]
  );
}
