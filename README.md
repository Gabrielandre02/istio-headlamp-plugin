# istio-headlamp-plugin

[![Artifact Hub](https://img.shields.io/endpoint?url=https://artifacthub.io/badge/repository/istio-headlamp-plugin)](https://artifacthub.io/packages/search?repo=istio-headlamp-plugin)
[![CI](https://github.com/eottabom/istio-headlamp-plugin/actions/workflows/ci.yml/badge.svg)](https://github.com/eottabom/istio-headlamp-plugin/actions/workflows/ci.yml)
[![Coverage](https://img.shields.io/endpoint?url=https://eottabom.github.io/istio-headlamp-plugin/coverage/badge.json)](https://eottabom.github.io/istio-headlamp-plugin/coverage/)

An Istio service mesh plugin for [Headlamp](https://headlamp.dev), built around two things
existing Istio UIs in Headlamp do not do:

**1. Every resource shows its spec, without opening the editor.**
Istio custom resources are almost entirely `spec`. A detail view that renders only metadata
and conditions tells you nothing about a `DestinationRule` or `ServiceEntry`, so you end up
clicking _Edit_ just to read the configuration. Here, typed sections render the parts we
model, and a generic recursive renderer covers everything else, including fields added by
Istio releases newer than this plugin.

**2. Ambient mode is first-class.**
Waypoints, ztunnel, `istio-cni`, namespace enrolment and the L4/L7 split are surfaced
directly, including the two ways an L7 `AuthorizationPolicy` misses its mark: reaching ztunnel
instead of a waypoint, where an ALLOW rule denies the traffic it was meant to allow and a DENY
rule can block nothing, or binding to nothing at all and leaving the traffic it was meant to
filter unchecked.

![Demo](docs/images/demo.gif)

## Install

### Download the GitHub release package

Download `eottabom-istio-headlamp-plugin-<version>.tar.gz` from the
[latest GitHub release](https://github.com/eottabom/istio-headlamp-plugin/releases/latest).
Use the plugin `.tar.gz` asset under **Assets**, not GitHub's **Source code** archives.
The package contains the built plugin; Node.js and npm are not needed to install it.

### Headlamp desktop (Linux / macOS)

Download and extract the package into the desktop app's plugin directory:
`~/.config/Headlamp/plugins` on Linux, `~/Library/Application Support/Headlamp/plugins`
on macOS.

```sh
VERSION="$(curl -fsSL https://api.github.com/repos/eottabom/istio-headlamp-plugin/releases/latest \
  | sed -n 's/.*"tag_name": *"v\([^"]*\)".*/\1/p')"
ARCHIVE="eottabom-istio-headlamp-plugin-${VERSION}.tar.gz"
curl -fL --output "$ARCHIVE" \
  "https://github.com/eottabom/istio-headlamp-plugin/releases/download/v${VERSION}/${ARCHIVE}"
if [ "$(uname)" = Darwin ]; then
  PLUGINS="$HOME/Library/Application Support/Headlamp/plugins"
else
  PLUGINS="$HOME/.config/Headlamp/plugins"
fi
mkdir -p "$PLUGINS"
tar -xzf "$ARCHIVE" -C "$PLUGINS"
```

On Windows, extract the same package into `%APPDATA%\Headlamp\Config\plugins`.
Restart Headlamp after installing. The extracted layout must be:

```text
plugins/
└── istio-headlamp-plugin/
    ├── main.js
    └── package.json
```

Keep any other files included in the package alongside these files.

### Headlamp in a cluster or container (GitHub Packages)

The [GitHub Package](https://github.com/eottabom/istio-headlamp-plugin/pkgs/container/istio-headlamp-plugin)
`ghcr.io/eottabom/istio-headlamp-plugin` contains the same built plugin at
`/plugins/istio-headlamp-plugin`. Tags are release versions (see
[Releases](https://github.com/eottabom/istio-headlamp-plugin/releases)) plus `latest`; pin a version in anything
long-lived so a new release does not change your cluster unannounced. It is a plugin delivery image, not a Headlamp server.

Add these fields to your Headlamp Deployment's Pod spec, retaining its existing image,
arguments, credentials and other settings:

```yaml
spec:
  template:
    spec:
      initContainers:
        - name: install-istio-plugin
          image: ghcr.io/eottabom/istio-headlamp-plugin:latest # or a pinned version
          command: ['/bin/sh', '-c']
          args: ['cp -R /plugins/. /headlamp/plugins/']
          volumeMounts:
            - name: headlamp-plugins
              mountPath: /headlamp/plugins
      containers:
        - name: headlamp # match your existing Headlamp container name
          # Keep your existing image and args; add -plugins-dir=/headlamp/plugins.
          volumeMounts:
            - name: headlamp-plugins
              mountPath: /headlamp/plugins
      volumes:
        - name: headlamp-plugins
          emptyDir: {}
```

This is a Deployment fragment, not a standalone manifest. If you already mount a plugin
volume, reuse it instead of replacing it. The init container copies the plugin before
Headlamp starts; configure Headlamp with `-plugins-dir=/headlamp/plugins` to load it.

For a local container, populate a directory with the package and mount it into Headlamp:

```sh
mkdir -p ./headlamp-plugins
docker run --rm \
  -v "$PWD/headlamp-plugins:/headlamp/plugins" \
  ghcr.io/eottabom/istio-headlamp-plugin:latest # or a pinned version
```

Mount that directory at `/headlamp/plugins` in your Headlamp container. Alternatively,
extract the release tarball into the same directory. See Headlamp's
[deployment guide](https://headlamp.dev/docs/latest/development/plugins/building/)
for plugin volumes and init containers.

### Plugin Catalog (desktop only)

If your desktop app includes **Plugin Catalog**, you can also search there for **Istio**.
This is a community plugin, so you may need to allow non-official plugins in the catalog.
Check that the source is `eottabom/istio-headlamp-plugin` before installing.
The **Plugins** settings page and the in-cluster UI are not the desktop Plugin Catalog.
[Artifact Hub](https://artifacthub.io/packages/headlamp/istio-headlamp-plugin/istio-headlamp-plugin)
indexes the package; its archive is hosted on GitHub Releases.

### Build a package from source

For development, use Node.js 22 and build the same installable archive:

```sh
git clone https://github.com/eottabom/istio-headlamp-plugin.git
cd istio-headlamp-plugin
npm ci
npm run build
npm run package
```

Install the resulting `eottabom-istio-headlamp-plugin-<version>.tar.gz` using the extraction
steps above. When copying a build manually, copy the **contents** of `dist/` and
`package.json` into `plugins/istio-headlamp-plugin/`; `main.js` must be directly inside
that directory, not inside a nested `dist/` directory. `dev/dev.sh desktop` copies this
layout to the desktop directory for your OS (see above) and any additional paths you pass to it.

### What it needs to read

The plugin needs read access to:

- **Istio APIs:** networking.istio.io, security.istio.io, telemetry.istio.io, extensions.istio.io
- **Gateway API:** Gateway objects
- **Kubernetes resources:** Namespaces, Services, Pods, Deployments and DaemonSets (ztunnel and istio-cni are looked up in every namespace an istiod is in, `istio-system` and `kube-system`)
- **Optional:** Deployments across namespaces, to find the istiod control-plane namespace (such as `aks-istio-system` on the AKS add-on; an istiod scaled to zero is passed over once its Pods are gone; falls back to `istio-system`). Without them, unless a running istiod is found in `istio-system`, a ztunnel or istio-cni not found in `istio-system` or `kube-system` is shown as "cannot determine" rather than absent, since it may run next to istiod
- **Optional:** ConfigMaps in that namespace, to find a custom mesh root namespace (Istio's default, `istio-system`, when no mesh config sets one, wherever istiod runs). Without them, or when the per-revision mesh configs there name different roots, the root is unconfirmed: an ambient `AuthorizationPolicy` that may be mesh-wide is shown as "cannot determine" rather than judged for one namespace
- **Optional:** GatewayClasses (cluster-scoped), whose `istio.io/waypoint-for` label and inbound-binding annotation decide which traffic a waypoint takes and which listener admits Services from other namespaces. Without them, a waypoint with no such label of its own, or whose listeners would admit a Service differently, is shown as unconfirmed, naming the GatewayClasses as what could not be read
- **Optional:** MutatingWebhookConfigurations (cluster-scoped), to confirm that a sidecar injector selects a namespace. Without them, namespace labels alone decide sidecar mode, and the page says "sidecars, not verified". With them, the Services the injectors call and the Deployments and EndpointSlices in those namespaces show whether the istiod behind an injector is scaled to zero with no ready endpoint on the port the webhook calls. New pods its webhook is called for are then rejected (`failurePolicy: Fail`), or start without a sidecar (`Ignore`) when no other injector is called for them, and AuthorizationPolicies there show "injector stopped". A pod no injector's object selector matches is told a restart adds no sidecar. Where those lists cannot be read, the reason and the policy chip ("injector unconfirmed") say the check could not be made.
- **Optional:** ControlPlaneRevisions (`mesh.cloud.google.com`) in `istio-system`, to recognise a GKE managed control plane (if that read is denied and no istiod is found, the overview says it cannot determine the control plane)
- **Optional:** `get` on `services/proxy` in the namespace of each Prometheus-compatible service the Traffic Map tries: the one set for the cluster, the Prometheus plugin's, and the well-known ones found. Without it the map says it is not allowed to read Prometheus.
- **Optional:** `get` on the Service `istio-system/prometheus`, for the Traffic Map to find Istio's Prometheus addon.
- **Optional:** `list` on Services in all namespaces, for the Traffic Map to find the other well-known services. The request is narrowed by name and label, but RBAC cannot narrow a `list` that way: this is a cluster-wide Service `list`. Without it the map says it could not look and uses only the addresses set.

Views that cannot read something say so rather than guessing.

## Features

Every Istio resource gets its own entry in the sidebar, and only for CRDs the cluster
actually has.

<img src="docs/images/sidebar.png" alt="Istio section of the Headlamp sidebar" width="260">

### Spec-first detail views

| Resource                                                                                      | What the detail page shows                                                                                                                      |
| --------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------- |
| `DestinationRule`                                                                             | Load balancing, connection pool (TCP + HTTP), outlier detection, upstream TLS, subsets with per-subset overrides, port-level settings           |
| `ServiceEntry`                                                                                | Hosts, location, resolution, ports, endpoints table, and a warning when the combination silently does nothing (e.g. `STATIC` with no endpoints) |
| `VirtualService`                                                                              | Per-route match summary, warnings for match fields a proxy ignores, relative traffic shares, timeouts/retries/fault/mirror                      |
| `Gateway` (Istio API)                                                                         | Servers table with port, protocol, hosts, TLS mode and credential                                                                               |
| `AuthorizationPolicy`                                                                         | Action, rules as from/to/when, and the ambient L7 enforcement check                                                                             |
| `PeerAuthentication`                                                                          | mTLS mode, port-level overrides, warnings for `PERMISSIVE` and `DISABLE`                                                                        |
| `RequestAuthentication`                                                                       | JWT rules with issuer, audiences, JWKS source and timeout, token location, what passes upstream, and space-delimited claims                     |
| `Telemetry`                                                                                   | Tracing, metrics and access logging, with sampling percentage                                                                                   |
| `WasmPlugin`                                                                                  | URL, phase, priority and plugin config                                                                                                          |
| `Sidecar`, `WorkloadEntry`, `WorkloadGroup`, `ProxyConfig`, `EnvoyFilter`, `TrafficExtension` | Typed header fields plus the full spec renderer                                                                                                 |

![DestinationRule detail](docs/images/destinationrule.png)

Lists carry the fields that make a resource identifiable, so a page of policies is readable
without opening any of them.

![AuthorizationPolicy list](docs/images/authorizationpolicies.png)

Every page ends with a **Full spec** section, so nothing in the resource is ever hidden.

### Ambient mode

- **Mesh Overview**: control-plane version, ztunnel and `istio-cni` DaemonSet health,
  ambient vs sidecar namespace counts, installed Istio APIs. While the Namespace or CRD
  list is still loading in any selected cluster, or cannot be read, the page says so
  instead of showing an empty inventory. When some clusters cannot be read, the counts are
  marked as not totals, clusters still loading are named apart from them, and the mode
  reads `Ambient (sidecars unconfirmed)` until every namespace is read. With allowed
  namespaces set in a cluster's settings, Headlamp lists only those there, and the counts
  say the settings limit them.
- **Waypoints**: every `istio-waypoint` Gateway, what it is enrolled for (resolved by
  scanning `istio.io/use-waypoint` labels across namespaces and Services), the L7 policies
  attached to its Gateway or, from the mesh root namespace, to its GatewayClass, and a
  warning for waypoints nothing routes through.
- **L7 enforcement check**: an `AuthorizationPolicy` using HTTP methods, paths, hosts or
  JWT claims is checked against what actually enforces it. Two Istio rules decide this, and
  both are easy to get wrong by hand:

  - only a `targetRef` attaches a policy to a waypoint. A `selector`, or neither, leaves the
    policy with whatever carries the workloads' traffic: their sidecars, which handle L7, or
    ztunnel in an ambient namespace.
  - ztunnel cannot evaluate L7, and what it does instead depends on the action. An ALLOW rule
    with HTTP attributes never matches, so the traffic it would allow is **denied** unless
    another rule or ALLOW policy allows it. A DENY rule loses its HTTP attributes, so it
    **blocks nothing**, or **more than written** when a port is left; rules are OR'd, so another
    rule may already cover the difference, and the page says so. `AUDIT` and `CUSTOM` policies
    never reach ztunnel at all.
  - a `targetRef` naming a Service with no waypoint behind it lands on nothing, and is not
    passed to ztunnel either, so the policy is simply **not enforced** for that Service.

  So the page names the enforcement point rather than guessing. A `use-waypoint` label is
  checked against the Gateways that exist, because a typo in that label otherwise reads as
  full coverage. When the mesh state, Services or Namespaces cannot be read, the page says
  it cannot determine enforcement instead of assuming.

  For example, a `DENY` policy with HTTP conditions, attached by `targetRef` to a Service that opted
  out of its waypoint. The targetRef has no waypoint to land on, so nothing enforces the policy
  and its conditions go unchecked.

- **Mesh column**: Headlamp's own Pod and workload lists gain an `Ambient` / `Sidecar` /
  `Out of mesh` column.

![Waypoints](docs/images/waypoints.png)

![Mesh column on the Pod list](docs/images/pods-mesh-column.png)

### Istio context on built-in pages

Istio sections are injected into Headlamp's own resource views:

- **Service** → VirtualServices routing to it, DestinationRules for its host, ServiceEntries
  claiming that host, AuthorizationPolicies, and its waypoint.
- **Pod** → mesh state with the reason, proxy image, waypoint.
- **Namespace** → dataplane mode, default waypoint, and the _effective_ mTLS mode resolved
  from namespace and mesh-wide `PeerAuthentication`.

The **Istio** section on the `reviews` Service links its routing resources,
authorization policies and waypoint:

![Istio section on the reviews Service: routing resources, policies and waypoint](docs/images/service-context.png)

### Traffic Map

**Istio → Traffic Map** draws the traffic between workloads, with or without mTLS,
from Istio's standard metrics: those of the selected namespaces, or of the whole
cluster when none is selected. It works for ambient and sidecar workloads.

It reads a Prometheus-compatible service (Prometheus, Thanos Query,
VictoriaMetrics) that scrapes Istio, through the API server's service proxy. For
each cluster, it uses, in this order:

1. the address set for the cluster in this plugin's settings, as
   `namespace/service:port/path`, for example `istio-system/prometheus:9090`;
   when set, it is the only one tried;
2. the address set in the [Headlamp Prometheus plugin](https://github.com/headlamp-k8s/plugins/tree/main/prometheus)
   for the cluster, when it is not left to auto-detect;
3. a well-known service: a Service labelled `headlamp-prometheus=true` (the label
   the Prometheus plugin looks for), `istio-system/prometheus`,
   `prometheus-operated`, or a Service labelled `app.kubernetes.io/name=prometheus`.
   Thanos Query and VictoriaMetrics are not looked up, as they often hold the
   metrics of several clusters and the map has no cluster filter: set their
   address instead.

A service is used only once a query shows it has the byte metrics the map reads.
The Prometheus plugin's address and up to six services found are checked
together, and the first in that order wins. The info icon next to Refresh says
which service the map reads and why, and names the others with Istio metrics, as
a team's own Prometheus may hold part of the traffic only. When none works, the
map says what it tried. A service found is kept for the session, until a query
to it fails; after a failure, opening the map again looks again. A refresh costs
one query, aggregated in Prometheus; nothing refreshes by itself.

The map opens on the traffic between namespaces. Selecting namespaces, or
double-clicking one, shows their workloads and the workloads they talk to.

Group By, Fold and Hide keep busy clusters readable: workloads can be grouped by
namespace or by app, a node reaching more than 10 peers has them folded into one
node (on by default), and flows under 1% of the traffic at both ends can be
hidden (off by default). The map says how many flows these keep from being drawn.

Behind a waypoint, the map draws client -> waypoint -> service: waypoints' own
reports are not read.

## Compatibility

- Headlamp v0.46 or later. Whether a list read everything a view needs is decided from how
  Headlamp keeps each cluster's answers across namespaces, which v0.46 introduced; on older
  releases a list can read as complete while a namespace is still loading.
- Istio 1.2x and 1.3x. Each resource registers every API version Istio serves for it
  (`networking.istio.io/v1`, `/v1beta1`, `/v1alpha3`, …) and Headlamp falls back through them.
- Sidebar entries appear only for CRDs actually installed in the cluster.
- Works against sidecar-only meshes; ambient views explain themselves when ztunnel is absent.

## Development

```sh
npm install
npm start          # watch build; open Headlamp desktop to see changes
npm run tsc        # type check
npm run lint       # lint
npm run build      # production build
npm run package    # tarball for distribution
```

### Local dev cluster

The plugin needs a cluster where Istio CRDs are readable; many production SSO roles cannot
list them. `dev/kind-istio-ambient.sh` builds one: kind + Gateway API + Istio ambient, plus
`dev/sample-istio-config.yaml`, which exercises every view, including two deliberately
broken resources (a `STATIC` ServiceEntry with no endpoints, an L7 `AuthorizationPolicy`
targeting a Service that opted out of its waypoint) so the warnings have something to catch.
`dev/traffic-addons.sh` adds what the Traffic Map reads: Istio's Prometheus addon, from the
release of the istiod that runs, and `dev/sample-traffic.yaml`.

```sh
./dev/kind-istio-ambient.sh
```

### Tests

The analysis that decides what the UI _claims_ about a resource lives in
`src/lib/analyze.ts` and `src/lib/mesh.ts` as pure functions, with no Headlamp or React
imports: which enforcement layer a policy needs, whether a ServiceEntry silently routes
nothing, how a host string resolves. Tests run those against fixtures captured from a real
Istio 1.30.1 ambient cluster, so they check behaviour against the shapes the API server
actually returns:

```sh
npm test
python3 scripts/capture-fixtures.py --context kind-istio-dev   # refresh fixtures
```

`e2e/` holds Playwright tests that load the built plugin into a real Headlamp and check the
pages against the sample mesh: the Istio pages, the L7 enforcement warning, the sections
added to Headlamp's own Service and Namespace pages, and the Traffic Map finding Istio's
Prometheus, or saying that an address set does not answer. `dev/dev.sh e2e` starts Headlamp in Docker
on the local dev cluster and runs them, first adding Prometheus and the sample traffic to a
cluster built before they were part of the setup and waiting until Prometheus has Istio
metrics; the **E2E** workflow does the same on every pull request that is ready for review. It does not run again on `main`, since a pull request can
only merge once this check has passed on a branch that is up to date with `main`.

```sh
./dev/dev.sh cluster   # once: kind + Istio ambient + samples
./dev/dev.sh serve     # build and leave Headlamp running on :4466 (PROFILE=base adds /headlamp on :4467)
./dev/dev.sh e2e       # own containers on :4476 and :4477/headlamp, runs the tests against both; extra args go to `playwright test`
./dev/dev.sh down      # stop the containers
```

`dev/e2e.sh` and `dev/deploy.sh` still work and call `dev.sh`.

## Layout

```
src/
  resources/      Typed KubeObject subclasses, one file per Istio API group
  registry/       Single source of truth: resource list -> sidebar, routes, columns, details
  components/
    common/       SpecTree (generic renderer), SpecSection, HostLink, Badges
    detail/       Typed detail sections per resource
  ambient/        Mesh Overview and Waypoints pages
  integration/    Sections and columns injected into Headlamp's built-in views
  lib/            Host/FQDN parsing, mesh membership, CRD and mesh-status detection
```

Adding a resource means adding one entry to `src/registry/resources.tsx`; routes, sidebar
entries, list columns and the detail page are all derived from it.

## Releasing

Only `eottabom` can execute the official release and image publication jobs. Run
**Release** from `main` in this repository, choosing `main` or `release/<version>`
as the source branch. Fork owners can run their own copies of the workflows,
but their tokens cannot publish to this repository or its GHCR package. Keep
repository write access limited to trusted maintainers: someone who can edit
workflows on `main` can also change these checks.

Run the **Release** workflow with the version without `v` and the source branch.
For a selective release, create `release/<version>` from `main` before deferred
changes land. If those changes are already on `main`, start from the last
released tag and cherry-pick only the fixes to ship. If `main` still contains
only the changes to ship, select `main` directly. The workflow requires the
source branch to contain the latest release tag. It verifies that branch's code,
commits the version and tags that commit on the source branch, publishes the
release tarball, and updates Artifact Hub metadata on `main` without merging
other branch changes. After releasing from a release branch, merge that branch
back into `main` before the next release so the new tag is in `main`'s history.
The workflow then calls **Publish GitHub Package** to publish the same artifact to GHCR for `linux/amd64`
and `linux/arm64`. Container tags use the exact version (for example, `1.2.3`), and
the newest stable release is also tagged `latest`.

The changelog is built from commit subjects since the previous tag: `feat:` becomes
_added_, `fix:` _fixed_ and `security:` _security_, in both the GitHub release notes and the
`changes` list Artifact Hub shows in the catalogue. Write those subjects for users.

If image publication fails after the release succeeds, rerun **Publish GitHub Package**
with that existing release version; do not recreate the release. On first publication,
set the package's visibility to **Public** in GitHub's package settings so clusters can
pull it without registry credentials. The image's source label links it to this repository.
