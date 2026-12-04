import { describe, expect, it } from 'vitest';
import {
  DEFAULT_TOKEN_LOCATIONS,
  jwksSource,
  spaceDelimitedClaims,
  tokenLocations,
  upstreamOutputs,
} from '../lib/jwtRule';

describe('RequestAuthentication JWT rule summary', () => {
  it('lists every location the token is read from, cookies included', () => {
    expect(
      tokenLocations({
        fromHeaders: [{ name: 'x-jwt', prefix: 'Bearer ' }, { name: 'x-raw' }],
        fromParams: ['token'],
        fromCookies: ['auth-token', 'session'],
      })
    ).toEqual([
      'header x-jwt (Bearer )',
      'header x-raw',
      'param token',
      'cookie auth-token',
      'cookie session',
    ]);
    expect(tokenLocations({ fromCookies: ['auth-token'] })).toEqual(['cookie auth-token']);
  });

  it('names both default locations when none is set', () => {
    expect(tokenLocations({ issuer: 'https://issuer.example' })).toEqual([]);
    expect(DEFAULT_TOKEN_LOCATIONS).toContain('Authorization: Bearer');
    expect(DEFAULT_TOKEN_LOCATIONS).toContain('access_token');
  });

  it('says what the upstream request gets from a verified token', () => {
    expect(upstreamOutputs({})).toEqual([]);
    expect(upstreamOutputs({ forwardOriginalToken: false })).toEqual([]);
    // Envoy removes a token from a header or parameter, but not from a cookie.
    expect(upstreamOutputs({ fromHeaders: [{ name: 'x-jwt' }], fromCookies: ['a', 'b'] })).toEqual([
      'token left in cookie a',
      'token left in cookie b',
    ]);
    expect(upstreamOutputs({ forwardOriginalToken: true, fromCookies: ['a'] })).toEqual([
      'original token',
    ]);
    expect(
      upstreamOutputs({
        forwardOriginalToken: true,
        outputPayloadToHeader: 'x-jwt-payload',
        outputClaimToHeaders: [
          { header: 'x-group', claim: 'group' },
          { header: 'x-env', claim: 'nested.env' },
        ],
      })
    ).toEqual([
      'original token',
      'payload in x-jwt-payload',
      'claim group in x-group',
      'claim nested.env in x-env',
    ]);
  });

  it('always splits scope and permission, and adds the rule own claims once', () => {
    expect(spaceDelimitedClaims({})).toEqual(['scope', 'permission']);
    expect(spaceDelimitedClaims({ spaceDelimitedClaims: ['roles', 'scope'] })).toEqual([
      'scope',
      'permission',
      'roles',
    ]);
  });

  it('names where the keys come from', () => {
    expect(jwksSource({ jwksUri: 'https://i.example/jwks' }).source).toBe('https://i.example/jwks');
    expect(jwksSource({ jwks: '{"keys":[]}' })).toEqual({ source: '(inline)', notes: [] });
    // Neither: the issuer's OpenID discovery document.
    expect(jwksSource({ issuer: 'https://i.example/' }).source).toBe(
      'https://i.example/.well-known/openid-configuration (discovery)'
    );
  });

  it('shows the fetch timeout only where keys are fetched', () => {
    // istiod's default, shown so a blank cell does not read as no timeout.
    expect(jwksSource({ jwksUri: 'https://i.example/jwks' }).notes).toEqual([
      'fetch timeout 5s (default)',
    ]);
    expect(jwksSource({ jwksUri: 'https://i.example/jwks', timeout: '10s' }).notes).toEqual([
      'fetch timeout 10s',
    ]);
    expect(jwksSource({ issuer: 'https://i.example', timeout: '10s' }).notes).toEqual([
      'fetch timeout 10s',
    ]);
    // Inline keys alone are never fetched.
    expect(jwksSource({ jwks: '{"keys":[]}', timeout: '10s' }).notes).toEqual([]);
  });
});
