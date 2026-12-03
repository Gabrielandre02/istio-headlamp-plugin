import { describe, expect, it } from 'vitest';
import { describeDestinationShares } from '../lib/virtualServiceWeights';

const weights = (...values: Array<number | undefined>) =>
  values.map(weight => ({ destination: { host: 'service' }, weight }));

describe('VirtualService destination shares', () => {
  it('normalizes relative weights instead of treating them as percentages', () => {
    expect(describeDestinationShares(weights(1, 3))).toEqual([
      '25% share (weight 1)',
      '75% share (weight 3)',
    ]);
    expect(describeDestinationShares(weights(25, 75))).toEqual([
      '25% share (weight 25)',
      '75% share (weight 75)',
    ]);
  });

  it('shows a single destination as receiving all traffic regardless of its weight', () => {
    expect(describeDestinationShares(weights(undefined))).toEqual(['100% share']);
    expect(describeDestinationShares(weights(0))).toEqual(['100% share (weight 0)']);
  });

  it('marks a zero-weight destination as receiving no traffic in a valid split', () => {
    expect(describeDestinationShares(weights(0, 3))).toEqual([
      '0% share · no traffic (weight 0)',
      '100% share (weight 3)',
    ]);
  });

  it('reads an omitted weight as 0, which istiod leaves out of the split', () => {
    expect(describeDestinationShares(weights(undefined, 3))).toEqual([
      '0% share · no traffic (weight unset = 0)',
      '100% share (weight 3)',
    ]);
    expect(describeDestinationShares(weights(1, undefined, 3))).toEqual([
      '25% share (weight 1)',
      '0% share · no traffic (weight unset = 0)',
      '75% share (weight 3)',
    ]);
  });

  it('flags a split whose weights total 0 instead of inventing a share', () => {
    expect(describeDestinationShares(weights(0, 0))).toEqual([
      'weight 0 · invalid: all weights are 0',
      'weight 0 · invalid: all weights are 0',
    ]);
    expect(describeDestinationShares(weights(0, undefined))).toEqual([
      'weight 0 · invalid: all weights are 0',
      'weight unset = 0 · invalid: all weights are 0',
    ]);
  });

  it('does not compute shares when a weight is negative', () => {
    expect(describeDestinationShares(weights(-1, 3))).toEqual([
      'weight -1 · share unknown',
      'weight 3 · share unknown',
    ]);
    // Validation rejects it on a single destination too, which would otherwise read as 100%.
    expect(describeDestinationShares(weights(-1))).toEqual(['weight -1 · share unknown']);
    expect(describeDestinationShares([{ weight: '50' as any }])).toEqual([
      'weight 50 · share unknown',
    ]);
  });

  it('does not fail on a null destination the CRD schema would reject', () => {
    expect(describeDestinationShares([null as any, { weight: 1 }])).toEqual([
      '0% share · no traffic (weight unset = 0)',
      '100% share (weight 1)',
    ]);
  });

  it('keeps a small positive share distinct from zero', () => {
    expect(describeDestinationShares(weights(1, 20000))).toEqual([
      '<0.01% share (weight 1)',
      '>99.99% share (weight 20000)',
    ]);
  });
});
