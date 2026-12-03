import { HTTPRouteDestination } from '../resources/types';

/**
 * Each destination's share of a route's traffic. Istio route weights are
 * relative to their sum, not percentages.
 *
 * `weight` is a proto3 int32, so an omitted weight is 0, and with more than one
 * destination istiod leaves a 0-weight destination out of the split
 * (`processDestination` in pilot/pkg/networking/core/route/route.go). Istio's
 * validation rejects negative weights and a split whose weights total 0.
 */
export function describeDestinationShares(destinations: HTTPRouteDestination[]): string[] {
  const configured = (weight: number | undefined) =>
    weight === undefined ? 'weight unset = 0' : `weight ${weight}`;
  const weights = destinations.map(d => d?.weight ?? 0);
  // Validation rejects a negative weight on any destination, a single one too.
  if (!weights.every(weight => Number.isFinite(weight) && weight >= 0)) {
    return destinations.map(d => `${configured(d?.weight)} · share unknown`);
  }

  // A single destination takes all traffic whatever its weight
  // (applyHTTPRouteDestination in pilot/pkg/networking/core/route/route.go).
  if (destinations.length === 1) {
    const weight = destinations[0]?.weight;
    return [`100% share${weight === undefined ? '' : ` (weight ${weight})`}`];
  }
  const total = weights.reduce((sum, weight) => sum + weight, 0);
  if (total === 0) {
    return destinations.map(d => `${configured(d?.weight)} · invalid: all weights are 0`);
  }

  return destinations.map((d, i) => {
    const weight = weights[i];
    if (weight === 0) return `0% share · no traffic (${configured(d?.weight)})`;

    const percent = (100 * weight) / total;
    const share =
      percent < 0.01
        ? '<0.01%'
        : percent > 99.99 && percent < 100
        ? '>99.99%'
        : `${Number(percent.toFixed(2))}%`;
    return `${share} share (weight ${weight})`;
  });
}
