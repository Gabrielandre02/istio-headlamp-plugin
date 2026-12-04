import { describe, expect, it } from 'vitest';
import {
  hasTrustDomains,
  isEmptyBlock,
  OPERATION_FIELDS,
  SOURCE_FIELDS,
  unknownFields,
} from '../lib/authzRule';

describe('AuthorizationPolicy rule fields', () => {
  it('covers every Source and Operation field, each with its negation', () => {
    // The fields of Source and Operation in the Istio 1.30.1 API and base CRDs.
    expect(SOURCE_FIELDS.map(f => f.key).sort()).toEqual(
      [
        'ipBlocks',
        'namespaces',
        'notIpBlocks',
        'notNamespaces',
        'notPrincipals',
        'notRemoteIpBlocks',
        'notRequestPrincipals',
        'notServiceAccounts',
        'principals',
        'remoteIpBlocks',
        'requestPrincipals',
        'serviceAccounts',
        'trustDomains',
        'notTrustDomains',
      ].sort()
    );
    expect(OPERATION_FIELDS.map(f => f.key).sort()).toEqual(
      [
        'hosts',
        'methods',
        'notHosts',
        'notMethods',
        'notPaths',
        'notPorts',
        'paths',
        'ports',
      ].sort()
    );
    for (const f of [...SOURCE_FIELDS, ...OPERATION_FIELDS]) {
      expect(f.negated).toBe(f.key.startsWith('not'));
    }
  });

  it('tells principals from Kubernetes service accounts', () => {
    const label = (key: string) => SOURCE_FIELDS.find(f => f.key === key)?.label;
    expect(label('principals')).toBe('principal');
    expect(label('notPrincipals')).toBe('principal');
    expect(label('serviceAccounts')).toBe('service account');
    expect(label('notServiceAccounts')).toBe('service account');
  });

  it('keeps fields it does not show, for InlineSpec', () => {
    // A field a later Istio adds, and a known one whose value is not a list.
    expect(
      unknownFields(
        {
          serviceAccounts: ['shop/frontend'],
          futureField: ['x'],
          principals: 'a',
          skipped: undefined,
        },
        SOURCE_FIELDS
      )
    ).toEqual({ futureField: ['x'], principals: 'a' });
    expect(unknownFields(undefined, SOURCE_FIELDS)).toEqual({});
  });

  it('flags trust domains, which some Istio versions do not enforce', () => {
    expect(hasTrustDomains({ trustDomains: ['example.com'] })).toBe(true);
    expect(hasTrustDomains({ notTrustDomains: ['example.com'] })).toBe(true);
    expect(hasTrustDomains({ trustDomains: [], namespaces: ['shop'] })).toBe(false);
    expect(hasTrustDomains(undefined)).toBe(false);
  });

  it('reads a block that sets nothing as matching any request', () => {
    expect(isEmptyBlock(undefined)).toBe(true);
    expect(isEmptyBlock({})).toBe(true);
    expect(isEmptyBlock({ principals: [], namespaces: undefined })).toBe(true);
    expect(isEmptyBlock({ notServiceAccounts: ['shop/legacy'] })).toBe(false);
    expect(isEmptyBlock({ trustDomains: ['example.com'] })).toBe(false);
    // An unknown field narrows the block too.
    expect(isEmptyBlock({ futureField: ['x'] })).toBe(false);
  });
});
