import { describe, expect, it } from 'vitest';
import { ListState } from '../lib/access';
import {
  Coverage,
  crdEmptyText,
  crdNote,
  dataPlaneMode,
  dataPlaneModeUnconfirmed,
  describeEnrolment,
  enrolmentEmptyText,
  enrolmentNote,
  namespacesScoped,
  showEnrolmentCounts,
} from '../lib/overviewParse';

const none = { ambient: 0, sidecar: 0 };
const mixed = { ambient: 2, sidecar: 1 };
const ambientOnly = { ambient: 1, sidecar: 0 };

const incomplete: ListState[] = ['loading', 'partial', 'unreadable'];

const complete: Coverage = { state: 'complete' };
const partial: Coverage = { state: 'partial' };
/** Some clusters failed and others have not answered yet. */
const partialPending: Coverage = { state: 'partial', pending: true };
/** Answered in full, but some cluster listed only its allowed namespaces. */
const scoped: Coverage = { state: 'complete', scoped: true };
const partialScoped: Coverage = { state: 'partial', scoped: true };
const of = (state: ListState): Coverage => ({ state });

describe('dataPlaneMode', () => {
  it('is sidecar without ambient, whatever the namespaces say', () => {
    expect(dataPlaneMode(false, none, complete)).toBe('Sidecar');
    expect(dataPlaneMode(false, mixed, of('unreadable'))).toBe('Sidecar');
  });

  it('adds sidecar once a namespace read uses sidecars', () => {
    expect(dataPlaneMode(true, mixed, complete)).toBe('Ambient + sidecar');
    expect(dataPlaneMode(true, mixed, partial)).toBe('Ambient + sidecar');
    expect(dataPlaneMode(true, ambientOnly, complete)).toBe('Ambient');
  });

  it.each(incomplete)('does not claim ambient only while the list is %s', state => {
    expect(dataPlaneMode(true, ambientOnly, of(state))).toBe('Ambient (sidecars unconfirmed)');
  });
});

describe('dataPlaneModeUnconfirmed', () => {
  it('flags "Ambient" only when the Namespace list has not fully answered', () => {
    expect(dataPlaneModeUnconfirmed(true, ambientOnly, complete)).toBe(false);
    for (const state of incomplete) {
      expect(dataPlaneModeUnconfirmed(true, ambientOnly, of(state))).toBe(true);
    }
  });

  it('does not flag a value the namespaces cannot change', () => {
    // A readable sidecar namespace already proves "Ambient + sidecar".
    expect(dataPlaneModeUnconfirmed(true, mixed, partial)).toBe(false);
    // Without ztunnel the mode is sidecar, however many namespaces were read.
    expect(dataPlaneModeUnconfirmed(false, none, of('unreadable'))).toBe(false);
  });
});

describe('describeEnrolment', () => {
  it('counts a completed list as the whole mesh', () => {
    expect(describeEnrolment(mixed, complete)).toBe('2 ambient, 1 sidecar namespaces');
    expect(describeEnrolment(ambientOnly, complete)).toBe('1 ambient namespace');
    expect(describeEnrolment({ ambient: 0, sidecar: 1 }, complete)).toBe('1 sidecar namespace');
    expect(describeEnrolment(none, complete)).toBe('No namespace is enrolled yet');
  });

  it('does not say nothing is enrolled before the list answers', () => {
    expect(describeEnrolment(none, of('loading'))).toBe('Checking namespaces');
  });

  it('says enrolment is unknown when the list is refused', () => {
    expect(describeEnrolment(none, of('unreadable'))).toBe(
      'Namespaces are not readable, so enrolment is unknown'
    );
  });

  it('scopes a partial count to the namespaces read', () => {
    expect(describeEnrolment(mixed, partial)).toBe(
      '2 ambient, 1 sidecar in the readable clusters; others are not readable'
    );
    expect(describeEnrolment({ ambient: 0, sidecar: 1 }, partial)).toBe(
      '1 sidecar in the readable clusters; others are not readable'
    );
    expect(describeEnrolment(none, partial)).toBe(
      'None enrolled in the readable clusters; others are not readable'
    );
  });

  // a answered, b refused, c pending: c is not unreadable, only not read yet.
  it('does not call a cluster still loading unreadable', () => {
    expect(describeEnrolment(mixed, partialPending)).toBe(
      '2 ambient, 1 sidecar in the readable clusters; others are not readable or still loading'
    );
  });
});

describe('Namespace enrolment section', () => {
  it('shows counts only for namespaces that were read', () => {
    expect(showEnrolmentCounts(complete)).toBe(true);
    expect(showEnrolmentCounts(partial)).toBe(true);
    expect(showEnrolmentCounts(of('loading'))).toBe(false);
    expect(showEnrolmentCounts(of('unreadable'))).toBe(false);
  });

  it('notes that partial counts are not totals', () => {
    // The chips show even with no enrolled row, so the note does too.
    expect(enrolmentNote(partial, 0)).toBe(
      'Namespaces in some clusters are not readable, so these counts are not totals.'
    );
    expect(enrolmentNote(partial, 2)).toMatch(/not totals/);
    for (const state of ['complete', 'unreadable'] as ListState[]) {
      expect(enrolmentNote(of(state), 2)).toBeUndefined();
    }
  });

  it('names clusters still loading apart from those that failed', () => {
    expect(enrolmentNote(partialPending, 2)).toBe(
      'Namespaces are not readable in some clusters and still loading in others, so these counts are not totals.'
    );
  });

  // Rows from a cluster that answered show while another is still pending.
  it('notes that rows shown while loading are not all of them', () => {
    expect(enrolmentNote(of('loading'), 2)).toBe(
      'Namespaces in some clusters are still loading, so more may be listed.'
    );
    // An empty table says "Loading namespaces…" itself.
    expect(enrolmentNote(of('loading'), 0)).toBeUndefined();
  });

  it.each([
    ['complete', 'No namespace is labelled for Istio.'],
    ['loading', 'Loading namespaces…'],
    [
      'unreadable',
      'Unknown — Namespaces are not readable, so enrolled namespaces cannot be listed.',
    ],
    ['partial', 'No namespace in the readable clusters is labelled for Istio.'],
  ] as [ListState, string][])('empty when %s: %s', (state, text) => {
    expect(enrolmentEmptyText(of(state))).toBe(text);
  });
});

describe('Installed Istio APIs section', () => {
  it.each([
    ['complete', 'No Istio CRDs found.'],
    ['loading', 'Loading Istio CRDs…'],
    ['unreadable', 'Unknown — CRDs are not readable, so installed Istio APIs cannot be listed.'],
    ['partial', 'No Istio CRDs found in the readable clusters.'],
  ] as [ListState, string][])('empty when %s: %s', (state, text) => {
    expect(crdEmptyText(of(state))).toBe(text);
  });

  it('notes that more APIs may be installed when a partial list shows some', () => {
    expect(crdNote(partial, 3)).toBe(
      'CRDs in some clusters are not readable, so more Istio APIs may be installed.'
    );
    expect(crdNote(of('loading'), 3)).toBe(
      'CRDs in some clusters are still loading, so more may be listed.'
    );
    // The empty text already says it, so the note would repeat it.
    expect(crdNote(partial, 0)).toBeUndefined();
    expect(crdNote(of('loading'), 0)).toBeUndefined();
    for (const state of ['complete', 'unreadable'] as ListState[]) {
      expect(crdNote(of(state), 3)).toBeUndefined();
    }
  });

  it('names clusters still loading apart from those that failed', () => {
    expect(crdNote(partialPending, 3)).toBe(
      'CRDs are not readable in some clusters and still loading in others, so more Istio APIs may be installed.'
    );
    expect(crdEmptyText(partialPending)).toBe(
      'No Istio CRDs found in the readable clusters; others are not readable or still loading.'
    );
  });
});

describe('a Namespace list scoped to allowed namespaces', () => {
  const noLimit = () => [];
  const result = (skipWatch?: boolean) => ({
    clusterResults: { a: { data: { skipWatch } } },
  });

  it('is scoped when a cluster that answered lists allowed namespaces', () => {
    expect(namespacesScoped(result(), ['a', 'b'], c => (c === 'a' ? ['shop'] : []))).toBe(true);
  });

  // b failed, so its limit says nothing about a's full list.
  it('ignores the allowed namespaces of a cluster that did not answer', () => {
    expect(namespacesScoped(result(), ['a', 'b'], c => (c === 'b' ? ['shop'] : []))).toBe(false);
  });

  it('takes every selected cluster when the result has no clusterResults', () => {
    expect(namespacesScoped({}, ['a', 'b'], c => (c === 'b' ? ['shop'] : []))).toBe(true);
  });

  // A label selector in the settings shows only on the list Headlamp built.
  it('is scoped when Headlamp built the list from allowed namespaces', () => {
    expect(namespacesScoped(result(true), ['a'], noLimit)).toBe(true);
  });

  it('is not scoped for a plain cluster-wide list', () => {
    expect(namespacesScoped(result(), ['a'], noLimit)).toBe(false);
    expect(namespacesScoped(undefined, ['a'], noLimit)).toBe(false);
  });

  // a allows only shop, b lists every namespace: the counts hold both, so
  // the wording speaks of the namespaces listed, not of the allowed ones.
  it('scopes the counts and empty text to the namespaces listed', () => {
    expect(describeEnrolment(mixed, scoped)).toBe('2 ambient, 1 sidecar in the listed namespaces');
    expect(describeEnrolment(none, scoped)).toBe('None enrolled in the listed namespaces');
    expect(showEnrolmentCounts(scoped)).toBe(true);
    expect(enrolmentNote(scoped, 0)).toBe(
      'Cluster settings limit which namespaces are listed, so these counts are not totals.'
    );
    expect(enrolmentEmptyText(scoped)).toBe('No listed namespace is labelled for Istio.');
  });

  it('does not claim ambient only from a scoped list', () => {
    expect(dataPlaneMode(true, ambientOnly, scoped)).toBe('Ambient (sidecars unconfirmed)');
    expect(dataPlaneModeUnconfirmed(true, ambientOnly, scoped)).toBe(true);
    expect(dataPlaneMode(true, mixed, scoped)).toBe('Ambient + sidecar');
  });

  // The readable clusters were listed only for their allowed namespaces too.
  it('names both limits when some clusters are unreadable and the rest scoped', () => {
    expect(describeEnrolment(mixed, partialScoped)).toBe(
      '2 ambient, 1 sidecar in the listed namespaces of the readable clusters; others are not readable'
    );
    expect(describeEnrolment(none, partialScoped)).toBe(
      'None enrolled in the listed namespaces of the readable clusters; others are not readable'
    );
    expect(enrolmentNote(partialScoped, 0)).toBe(
      'Namespaces in some clusters are not readable, and cluster settings limit which namespaces are listed, so these counts are not totals.'
    );
    expect(enrolmentEmptyText(partialScoped)).toBe(
      'No listed namespace in the readable clusters is labelled for Istio.'
    );
    expect(showEnrolmentCounts(partialScoped)).toBe(true);
    expect(dataPlaneMode(true, ambientOnly, partialScoped)).toBe('Ambient (sidecars unconfirmed)');
  });

  it('names all three when clusters failed, others are loading and some are scoped', () => {
    expect(enrolmentNote({ state: 'partial', pending: true, scoped: true }, 1)).toBe(
      'Namespaces are not readable in some clusters and still loading in others, and cluster settings limit which namespaces are listed, so these counts are not totals.'
    );
  });

  it('keeps loading and refused lists as they are', () => {
    expect(describeEnrolment(none, { state: 'loading', scoped: true })).toBe('Checking namespaces');
    expect(enrolmentEmptyText({ state: 'unreadable', scoped: true })).toMatch(/^Unknown/);
  });
});
