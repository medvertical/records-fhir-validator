import { afterEach, describe, expect, it, vi } from 'vitest';
import axios from 'axios';
import { TerminologyApiClient } from '../terminology-api-client.js';
import { TerminologyHierarchyValidator } from '../terminology-hierarchy-validator.js';
import {
  getTerminologyHttpTransport,
  setTerminologyHttpTransport,
  type TerminologyHttpTransport,
} from '../terminology-http-transport.js';

describe('TerminologyHttpTransport', () => {
  afterEach(() => {
    setTerminologyHttpTransport(undefined);
    vi.restoreAllMocks();
  });

  it('routes TerminologyApiClient, OAuth2 token acquisition, and TerminologyHierarchyValidator through a custom transport', async () => {
    const get = vi.fn(async (url: string) => {
      if (url.endsWith('/ValueSet/$expand')) {
        return {
          status: 200,
          statusText: 'OK',
          headers: {},
          config: {},
          data: {
            resourceType: 'ValueSet',
            expansion: {
              contains: [{ system: 'http://loinc.org', code: '1234-5' }],
            },
          },
        };
      }
      if (url.endsWith('/CodeSystem/$subsumes')) {
        return {
          status: 200,
          statusText: 'OK',
          headers: {},
          config: {},
          data: {
            resourceType: 'Parameters',
            parameter: [{ name: 'outcome', valueCode: 'subsumes' }],
          },
        };
      }
      return {
        status: 200,
        statusText: 'OK',
        headers: {},
        config: {},
        data: {
          resourceType: 'Parameters',
          parameter: [{ name: 'result', valueBoolean: true }],
        },
      };
    });
    const post = vi.fn(async (url: string) => {
      if (url === 'https://auth.example.test/oauth/token') {
        return {
          status: 200,
          statusText: 'OK',
          headers: {},
          config: {},
          data: { access_token: 'transport-token', expires_in: 3600 },
        };
      }
      return {
        status: 200,
        statusText: 'OK',
        headers: {},
        config: {},
        data: {
          resourceType: 'Parameters',
          parameter: [{ name: 'result', valueBoolean: true }],
        },
      };
    });

    const customTransport: TerminologyHttpTransport = {
      get: get as unknown as TerminologyHttpTransport['get'],
      post: post as unknown as TerminologyHttpTransport['post'],
    };
    setTerminologyHttpTransport(customTransport);
    expect(getTerminologyHttpTransport()).toBe(customTransport);

    const client = new TerminologyApiClient({
      strategy: 'server-first',
      serverUrl: 'https://tx.example.test/r4',
      auth: {
        type: 'oauth2',
        clientId: 'client-id',
        clientSecret: 'client-secret',
        tokenUrl: 'https://auth.example.test/oauth/token',
      },
    });

    await expect(client.expandValueSet('http://example.test/ValueSet/vital-signs')).resolves.toEqual(
      new Set(['1234-5', 'http://loinc.org|1234-5']),
    );
    await expect(
      client.validateCode('1234-5', 'http://loinc.org', 'http://example.test/ValueSet/vital-signs', 'required'),
    ).resolves.toBe(true);
    await expect(client.validateCodeInCodeSystem('1234-5', 'http://loinc.org')).resolves.toMatchObject({
      valid: true,
    });
    await expect(client.subsumes('http://snomed.info/sct', '100', '200')).resolves.toBe('subsumes');

    const hierarchyValidator = new TerminologyHierarchyValidator({
      serverUrl: 'https://tx.example.test/r4',
    });
    await expect(hierarchyValidator.checkSnomedSubsumption('100', '200')).resolves.toMatchObject({
      outcome: 'subsumes',
      checkable: true,
    });

    expect(post).toHaveBeenCalledTimes(1);
    expect(post).toHaveBeenCalledWith(
      'https://auth.example.test/oauth/token',
      expect.any(String),
      expect.objectContaining({ headers: expect.any(Object) }),
    );
    expect(get.mock.calls.map(([calledUrl]) => calledUrl)).toEqual([
      'https://tx.example.test/r4/ValueSet/$expand',
      'https://tx.example.test/r4/ValueSet/$validate-code',
      'https://tx.example.test/r4/CodeSystem/$validate-code',
      'https://tx.example.test/r4/CodeSystem/$subsumes',
      'https://tx.example.test/r4/CodeSystem/$subsumes',
    ]);
  });

  it('restores default dynamic axios delegation when cleared with undefined', async () => {
    const customGet = vi.fn();
    setTerminologyHttpTransport({
      get: customGet as unknown as TerminologyHttpTransport['get'],
      post: vi.fn() as unknown as TerminologyHttpTransport['post'],
    });
    setTerminologyHttpTransport(undefined);

    const axiosGetSpy = vi.spyOn(axios, 'get').mockResolvedValue({
      data: {
        resourceType: 'Parameters',
        parameter: [{ name: 'outcome', valueCode: 'equivalent' }],
      },
    } as never);

    const validator = new TerminologyHierarchyValidator({
      serverUrl: 'https://tx.example.test/r4',
    });
    await expect(validator.checkSnomedSubsumption('100', '100')).resolves.toMatchObject({
      outcome: 'equivalent',
      checkable: true,
    });
    expect(customGet).not.toHaveBeenCalled();
    expect(axiosGetSpy).toHaveBeenCalledTimes(1);
  });

  it('supports OAuth2 password grant without clientSecret for public Keycloak clients', async () => {
    const get = vi.fn().mockResolvedValue({
      status: 200,
      data: {
        resourceType: 'Parameters',
        parameter: [{ name: 'result', valueBoolean: true }],
      },
    });
    const post = vi.fn().mockResolvedValue({
      status: 200,
      data: { access_token: 'keycloak-pw-token', expires_in: 300 },
    });

    setTerminologyHttpTransport({
      get: get as unknown as TerminologyHttpTransport['get'],
      post: post as unknown as TerminologyHttpTransport['post'],
    });

    const client = new TerminologyApiClient({
      strategy: 'server-first',
      serverUrl: 'https://tx.blaze.example/fhir',
      auth: {
        type: 'oauth2',
        clientId: 'admin-cli',
        username: 'demo',
        password: 'demo-password',
        tokenUrl: 'https://auth.blaze.example/realms/mii-blaze/protocol/openid-connect/token',
      },
    });

    await expect(client.validateCodeInCodeSystem('718-7', 'http://loinc.org')).resolves.toMatchObject({
      valid: true,
    });

    expect(post).toHaveBeenCalledWith(
      'https://auth.blaze.example/realms/mii-blaze/protocol/openid-connect/token',
      'grant_type=password&client_id=admin-cli&username=demo&password=demo-password',
      expect.objectContaining({ headers: { 'Content-Type': 'application/x-www-form-urlencoded' } }),
    );
    expect(get).toHaveBeenCalledWith(
      'https://tx.blaze.example/fhir/CodeSystem/$validate-code',
      expect.objectContaining({
        headers: expect.objectContaining({ Authorization: 'Bearer keycloak-pw-token' }),
      }),
    );
  });
});
