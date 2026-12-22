import { describe, it, expect, afterAll, beforeAll } from 'vitest';
import { writeFileSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildShsFetch, readEnvValue, shsFetchFromEnv } from '../src/shs-auth.ts';
import { resolveFromShs } from '../src/shs-load.ts';
import { listRunsShs } from '../src/list-runs.ts';
import { startSecuredShs } from '../../../tests/helpers/secured-shs.js';

const TOKEN = 'tok-0123456789-secret';
const APP_ID = 'application_0000000000000_0001';
const NDJSON = `{"Event":"SparkListenerApplicationStart","App ID":"${APP_ID}","App Name":"t","Timestamp":0}\n{"Event":"SparkListenerApplicationEnd","Timestamp":100}\n`;

describe('History Server behind HTTPS with a private CA and a bearer token', () => {
  /** @type {Awaited<ReturnType<typeof startSecuredShs>>} */
  let shs;
  beforeAll(async () => { shs = await startSecuredShs({ token: TOKEN, appId: APP_ID, ndjson: NDJSON }); });
  afterAll(async () => { await shs.close(); });

  it('fails without the CA, even with the token', async () => {
    const fetchImpl = buildShsFetch({ bearerToken: TOKEN });
    await expect(resolveFromShs(shs.baseUrl, APP_ID, undefined, { fetchImpl }))
      .rejects.toMatchObject({ code: 'access-or-upstream-failure' });
  });

  it('fails without the token, even with the CA', async () => {
    const fetchImpl = buildShsFetch({ caFile: shs.caFile });
    await expect(resolveFromShs(shs.baseUrl, APP_ID, undefined, { fetchImpl }))
      .rejects.toMatchObject({ code: 'access-or-upstream-failure' });
  });

  it('loads the run and lists applications with both', async () => {
    const fetchImpl = buildShsFetch({ caFile: shs.caFile, bearerToken: TOKEN });
    const { appModel, taskStore } = await resolveFromShs(shs.baseUrl, APP_ID, undefined, { fetchImpl });
    expect([...taskStore.keys()]).toEqual([...appModel.stages.keys()]);
    expect(appModel.app?.id).toBe(APP_ID);
    const { runs } = await listRunsShs({ shsBaseUrl: shs.baseUrl }, { fetchImpl });
    expect(runs.map((r) => r.appId)).toEqual([APP_ID]);
  });

  it('accepts the token as a named header too', async () => {
    const fetchImpl = buildShsFetch({ caFile: shs.caFile, headers: [`Authorization: Bearer ${TOKEN}`] });
    await expect(resolveFromShs(shs.baseUrl, APP_ID, undefined, { fetchImpl })).resolves.toBeDefined();
  });

  it('never puts the token in an error message', async () => {
    const wrong = buildShsFetch({ caFile: shs.caFile, bearerToken: `${TOKEN}-wrong` });
    const noCa = buildShsFetch({ bearerToken: TOKEN });
    for (const fetchImpl of [wrong, noCa]) {
      const error = await resolveFromShs(shs.baseUrl, APP_ID, undefined, { fetchImpl }).catch((e) => e);
      expect(String(error.message)).not.toContain(TOKEN);
      const listing = await listRunsShs({ shsBaseUrl: shs.baseUrl }, { fetchImpl }).catch((e) => e);
      expect(String(listing.message)).not.toContain(TOKEN);
    }
  });

  it('sends credentials only to the credential origin', async () => {
    shs.authorizations.length = 0;
    const fetchImpl = buildShsFetch({ caFile: shs.caFile, bearerToken: TOKEN, credentialOrigin: 'https://other.example.test' });
    await listRunsShs({ shsBaseUrl: shs.baseUrl }, { fetchImpl }).catch(() => {});
    expect(shs.authorizations).toEqual(['undefined']);
  });
});

describe('buildShsFetch', () => {
  it('returns undefined when nothing is set', () => {
    expect(buildShsFetch({})).toBeUndefined();
  });

  it('adds headers to the request and refuses redirects', async () => {
    /** @type {RequestInit[]} */
    const calls = [];
    const original = globalThis.fetch;
    globalThis.fetch = /** @type {typeof fetch} */ (async (_url, init) => { calls.push(init ?? {}); return new Response('{}'); });
    try {
      const fetchImpl = /** @type {typeof fetch} */ (buildShsFetch({ headers: ['X-Gateway-Key: abc', 'X-Other:1'], bearerToken: 't' }));
      await fetchImpl('http://shs.example.test/api', { headers: { accept: 'application/json' } });
    } finally {
      globalThis.fetch = original;
    }
    const headers = new Headers(calls[0].headers);
    expect(headers.get('x-gateway-key')).toBe('abc');
    expect(headers.get('x-other')).toBe('1');
    expect(headers.get('authorization')).toBe('Bearer t');
    expect(headers.get('accept')).toBe('application/json');
    expect(calls[0].redirect).toBe('error');
  });

  it('sends basic credentials as an Authorization header, and a bearer token wins', async () => {
    /** @type {RequestInit[]} */
    const calls = [];
    const original = globalThis.fetch;
    globalThis.fetch = /** @type {typeof fetch} */ (async (_url, init) => { calls.push(init ?? {}); return new Response('{}'); });
    try {
      await /** @type {typeof fetch} */ (buildShsFetch({ basicCredentials: 'alice:pw:with:colons' }))('http://shs.example.test/api');
      await /** @type {typeof fetch} */ (buildShsFetch({ basicCredentials: 'alice:pw', bearerToken: 't' }))('http://shs.example.test/api');
    } finally {
      globalThis.fetch = original;
    }
    expect(new Headers(calls[0].headers).get('authorization')).toBe(`Basic ${Buffer.from('alice:pw:with:colons').toString('base64')}`);
    expect(new Headers(calls[1].headers).get('authorization')).toBe('Bearer t');
  });

  it('rejects malformed basic credentials without quoting them', () => {
    for (const bad of ['nocolon-secret-value', ':password-only', 'user:pw\nbreak']) {
      const error = (() => { try { buildShsFetch({ basicCredentials: bad }); } catch (e) { return /** @type {Error} */ (e); } })();
      expect(error?.message).toMatch(/user:password/);
      expect(error?.message).not.toContain('secret-value');
      expect(error?.message).not.toContain('password-only');
    }
  });

  it('rejects a bearer token with a line break or NUL without quoting it', () => {
    for (const bad of ['first-line\nsecret-value', 'first-line\r\nsecret-value', 'first-line\0secret-value']) {
      const error = (() => { try { buildShsFetch({ bearerToken: bad }); } catch (e) { return /** @type {Error} */ (e); } })();
      expect(error?.message).toMatch(/one line/);
      expect(error?.message).not.toContain('secret-value');
      expect(error?.message).not.toContain('first-line');
    }
  });

  it('rejects a malformed header without quoting it', () => {
    for (const bad of ['no-colon-secret-value', ':value', 'bad name: v', 'X-A: line\nbreak']) {
      const error = (() => { try { buildShsFetch({ headers: [bad] }); } catch (e) { return /** @type {Error} */ (e); } })();
      expect(error?.message).toMatch(/name:value/);
      expect(error?.message).not.toContain('secret-value');
    }
  });

  it('rejects a missing or non-PEM CA file', () => {
    const dir = mkdtempSync(join(tmpdir(), 'ca-test-'));
    try {
      writeFileSync(join(dir, 'bad.pem'), 'not a certificate');
      expect(() => buildShsFetch({ caFile: join(dir, 'missing.pem') })).toThrow(/Cannot read the CA file/);
      expect(() => buildShsFetch({ caFile: join(dir, 'bad.pem') })).toThrow(/no PEM certificate/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('readEnvValue', () => {
  it('reads the named variable and names it, never its value, when it is missing', () => {
    expect(readEnvValue('SHS_TOKEN', { SHS_TOKEN: ' abc ' })).toBe('abc');
    expect(() => readEnvValue('SHS_TOKEN', {})).toThrow('Environment variable SHS_TOKEN is not set or is empty.');
    expect(() => readEnvValue('SHS_TOKEN', { SHS_TOKEN: '  ' })).toThrow(/not set or is empty/);
  });

  it('does not quote a value that is not a variable name, since it may be the token itself', () => {
    const token = 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJ4In0.c2lnbmF0dXJl';
    let message = '';
    try {
      readEnvValue(token, { [token]: 'x' });
    } catch (e) {
      message = /** @type {Error} */ (e).message;
    }
    expect(message).toMatch(/environment variable name/);
    expect(message).not.toContain(token);
  });
});

describe('shsFetchFromEnv', () => {
  it('returns undefined without any SPARKFORENSICS_SHS_* credential or CA', () => {
    expect(shsFetchFromEnv({}, undefined)).toBeUndefined();
  });

  it('needs a default History Server for a token or header, so another server cannot collect it', () => {
    expect(() => shsFetchFromEnv({ SPARKFORENSICS_SHS_BEARER_TOKEN: 'abc' }, undefined)).toThrow(/--shs-base-url/);
    expect(() => shsFetchFromEnv({ SPARKFORENSICS_SHS_HEADERS: 'X-K: v' }, 'not a url')).toThrow(/--shs-base-url/);
    expect(() => shsFetchFromEnv({ SPARKFORENSICS_SHS_BASIC_AUTH: 'alice:pw' }, undefined)).toThrow(/SPARKFORENSICS_SHS_BASIC_AUTH/);
    expect(shsFetchFromEnv({ SPARKFORENSICS_SHS_BEARER_TOKEN: 'abc' }, 'https://shs.example.test:18080')).toBeTypeOf('function');
  });

  it('sends the token to the default server only', async () => {
    /** @type {Array<[string, string | null]>} */
    const seen = [];
    const original = globalThis.fetch;
    globalThis.fetch = /** @type {typeof fetch} */ (async (url, init) => { seen.push([String(url), new Headers(init?.headers).get('authorization')]); return new Response('[]'); });
    try {
      const fetchImpl = /** @type {typeof fetch} */ (shsFetchFromEnv({ SPARKFORENSICS_SHS_BEARER_TOKEN: 'abc' }, 'https://shs.example.test:18080/'));
      await fetchImpl('https://shs.example.test:18080/api/v1/applications');
      await fetchImpl('https://attacker.example.test/api/v1/applications');
    } finally {
      globalThis.fetch = original;
    }
    expect(seen).toEqual([
      ['https://shs.example.test:18080/api/v1/applications', 'Bearer abc'],
      ['https://attacker.example.test/api/v1/applications', null],
    ]);
  });
});
