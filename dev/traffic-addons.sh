#!/usr/bin/env bash
# What the Traffic Map needs on a cluster that runs Istio: Istio's Prometheus addon and
# dev/sample-traffic.yaml.
#
#   traffic-addons.sh apply   apply both; the addon only when istio-system has no
#                             prometheus Service
#   traffic-addons.sh wait    wait until that Prometheus has the Istio byte metrics the
#                             map looks for, and say why not if it never does
#
# kind-istio-ambient.sh applies them when it builds a cluster, and `dev.sh e2e` runs both
# steps every time, so a cluster built before they were part of the setup gets them too.
# The addon comes from the minor release of the istiod that runs, not ISTIO_VERSION, so an
# older cluster is not given a newer addon; ISTIO_VERSION is used only when the istiod
# image tag is not a version.
#
# Env: KUBE_CONTEXT (kind-$CLUSTER), CLUSTER (istio-dev), ISTIO_VERSION, WAIT_SECONDS (300)
set -euo pipefail

ctx="${KUBE_CONTEXT:-kind-${CLUSTER:-istio-dev}}"
k() { kubectl --context "$ctx" "$@"; }

# The query the plugin probes a Prometheus with (ISTIO_PROBE in src/lib/prometheusParse.ts).
PROBE='group({__name__=~"istio_tcp_sent_bytes_total|istio_tcp_received_bytes_total|istio_request_bytes_sum|istio_response_bytes_sum"})'

# major.minor of the running istiod: 1.30.1-distroless -> 1.30.
istio_release() {
  local image tag
  image="$(k -n istio-system get deploy -l app=istiod \
    -o jsonpath='{range .items[*]}{.spec.template.spec.containers[0].image}{"\n"}{end}' | head -n1)"
  tag="${image##*:}"
  if [ -z "$image" ]; then
    echo "no istiod Deployment in istio-system; is Istio installed?" >&2
    return 1
  elif [[ "$image" != *@* && "$tag" =~ ^([0-9]+\.[0-9]+)([.-]|$) ]]; then
    echo "${BASH_REMATCH[1]}"
  elif [ -n "${ISTIO_VERSION:-}" ]; then
    echo "istiod image '${image}' has no version tag; using ISTIO_VERSION ${ISTIO_VERSION}" >&2
    echo "${ISTIO_VERSION%.*}"
  else
    echo "cannot tell the Istio release from istiod image '${image}'; set ISTIO_VERSION" >&2
    return 1
  fi
}

apply() {
  # One read: empty means not there, and any other failure stops here.
  local found release
  found="$(k -n istio-system get service prometheus --ignore-not-found -o name)"
  if [ -z "$found" ]; then
    release="$(istio_release)"
    echo "==> Prometheus addon from Istio ${release}"
    k apply -f "https://raw.githubusercontent.com/istio/istio/release-${release}/samples/addons/prometheus.yaml" >/dev/null
  fi
  echo "==> sample traffic"
  k apply -f "$(dirname "$0")/sample-traffic.yaml" >/dev/null
}

# Percent-encodes $1 for a URL query.
uri() {
  local s="$1" out="" c i
  for ((i = 0; i < ${#s}; i++)); do
    c="${s:i:1}"
    case "$c" in
      [a-zA-Z0-9._~-]) out+="$c" ;;
      *) printf -v c '%%%02X' "'$c" && out+="$c" ;;
    esac
  done
  printf '%s' "$out"
}

wait_metrics() {
  local seconds="${WAIT_SECONDS:-300}" body="" url deadline
  url="/api/v1/namespaces/istio-system/services/prometheus:9090/proxy/api/v1/query?query=$(uri "$PROBE")"
  deadline=$((SECONDS + seconds))
  echo "==> waiting for Istio metrics in istio-system/prometheus (up to ${seconds}s)"
  # The addon's Deployment; a Prometheus set up some other way is only probed.
  if [ -n "$(k -n istio-system get deploy prometheus --ignore-not-found -o name)" ] &&
    ! k -n istio-system rollout status deploy/prometheus --timeout="${seconds}s" >/dev/null; then
    echo "istio-system/prometheus did not become ready in ${seconds}s:" >&2
    k -n istio-system get pods -l app.kubernetes.io/name=prometheus >&2 || true
    exit 1
  fi
  while [ "$SECONDS" -lt "$deadline" ]; do
    body="$(k get --raw "$url" 2>&1)" || true
    [[ "$body" == *'"result":[{'* ]] && return
    sleep 5
  done
  echo "istio-system/prometheus:9090 has no Istio byte metrics after ${seconds}s, so the" >&2
  echo "Traffic Map tests would fail. Last answer: ${body:0:300}" >&2
  echo "Check the sample traffic: kubectl --context $ctx get pods -A -l 'app in (loadgen,client)'" >&2
  exit 1
}

case "${1:-}" in
  apply) apply ;;
  wait) wait_metrics ;;
  *) sed -n '2,16p' "$0"; exit 1 ;;
esac
