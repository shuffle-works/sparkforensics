import { readFileSync } from 'node:fs';
import { request as httpRequest } from 'node:http';
import { request as httpsRequest } from 'node:https';
import { Readable } from 'node:stream';
import * as tls from 'node:tls';
import { normalizeBaseUrl } from './shs-request.js';

export interface ShsAuthOptions {
  /** Extra request headers, each written `name:value`. */
  headers?: readonly string[];
  /** Sent as `Authorization: Bearer <token>`. Wins over `basicCredentials`. */
  bearerToken?: string;
  /** `user:password`, sent as `Authorization: Basic <base64>`. */
  basicCredentials?: string;
  /**
   * PEM file with a certificate authority to trust, in addition to the system ones. Before Node 22.15
   * only the bundled roots and this file are trusted, without NODE_EXTRA_CA_CERTS.
   */
  caFile?: string;
  /** When set, headers and the token go only to this origin; other servers get a plain request. */
  credentialOrigin?: string;
}

const HEADER_NAME_RE = /^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/;
const ENV_NAME_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;

// The messages below never quote a header or a token: a mistyped value may be the secret itself.
function parseHeader(spec: string): [string, string] {
  const colon = spec.indexOf(':');
  const name = colon > 0 ? spec.slice(0, colon).trim() : '';
  const value = colon > 0 ? spec.slice(colon + 1).trim() : '';
  if (!HEADER_NAME_RE.test(name) || /[\r\n\0]/.test(value)) {
    throw new Error('A History Server header must be written name:value, with a valid header name and a one-line value.');
  }
  return [name, value];
}

/** The value held by the environment variable `name`. Throws when it is unset or empty, naming the variable but never a value. */
export function readEnvValue(name: string, env: NodeJS.ProcessEnv = process.env): string {
  if (!ENV_NAME_RE.test(name)) throw new Error('An --*-env option takes an environment variable name, which this is not.');
  const value = env[name]?.trim();
  if (!value) throw new Error(`Environment variable ${name} is not set or is empty.`);
  return value;
}

function basicAuthorization(credentials: string): string {
  const colon = credentials.indexOf(':');
  if (colon < 1 || /[\r\n\0]/.test(credentials)) throw new Error('History Server basic credentials must be written user:password.');
  return `Basic ${Buffer.from(credentials).toString('base64')}`;
}

function readCaFile(path: string): string {
  let pem: string;
  try {
    pem = readFileSync(path, 'utf8');
  } catch (e) {
    throw new Error(`Cannot read the CA file ${path} (${(e as NodeJS.ErrnoException).code ?? 'error'}).`);
  }
  if (!pem.includes('-----BEGIN CERTIFICATE-----')) throw new Error(`The CA file ${path} holds no PEM certificate.`);
  return pem;
}

// An explicit `ca` replaces Node's default trust store, so start from that store (bundled roots plus
// NODE_EXTRA_CA_CERTS and, with --use-system-ca, the OS store) where this Node can list it.
function defaultCaCertificates(): readonly string[] {
  const withDefaults = tls as typeof tls & { getCACertificates?: (type: 'default') => string[] };
  return withDefaults.getCACertificates?.('default') ?? tls.rootCertificates;
}

function urlOf(input: Parameters<typeof fetch>[0]): URL {
  return new URL(input instanceof Request ? input.url : String(input));
}

// Node's global fetch cannot take a CA, so a request that needs one goes through node:https.
function fetchWithCa(ca: string[]): typeof fetch {
  return (input, init) => new Promise((resolve, reject) => {
    const url = urlOf(input);
    const send = url.protocol === 'https:' ? httpsRequest : httpRequest;
    const req = send(url, {
      method: init?.method ?? 'GET',
      headers: Object.fromEntries(new Headers(init?.headers)),
      ca,
      signal: init?.signal ?? undefined,
    }, (res) => {
      const status = res.statusCode ?? 0;
      if (status >= 300 && status < 400) {
        res.resume();
        reject(new TypeError('fetch failed', { cause: new Error('The History Server answered with a redirect.') }));
        return;
      }
      const headers = new Headers();
      for (const [name, value] of Object.entries(res.headers)) {
        for (const v of Array.isArray(value) ? value : [value]) if (v !== undefined) headers.append(name, v);
      }
      // Readable.toWeb is typed with node:stream/web's ReadableStream, which the DOM lib's does not accept.
      // ast-grep-ignore: no-unknown-cast
      const body = [204, 205].includes(status) ? null : Readable.toWeb(res) as unknown as ReadableStream<Uint8Array>;
      resolve(new Response(body, { status, statusText: res.statusMessage, headers }));
    });
    req.on('error', reject);
    req.end();
  });
}

/**
 * A `fetch` for History Server requests that adds the given headers and bearer token and trusts the
 * given CA. Returns undefined when none is set, so the caller keeps the global fetch. Redirects are
 * never followed, so a credential cannot leave for another host. Throws an Error that names the
 * problem without quoting a header or token.
 */
export function buildShsFetch({ headers = [], bearerToken, basicCredentials, caFile, credentialOrigin }: ShsAuthOptions): typeof fetch | undefined {
  const credentials = new Headers(headers.map(parseHeader));
  if (basicCredentials) credentials.set('authorization', basicAuthorization(basicCredentials));
  if (bearerToken) {
    if (/[\r\n\0]/.test(bearerToken)) throw new Error('A History Server bearer token must be one line.');
    credentials.set('authorization', `Bearer ${bearerToken}`);
  }
  const hasCredentials = [...credentials].length > 0;
  const ca = caFile ? [...defaultCaCertificates(), readCaFile(caFile)] : undefined;
  if (!hasCredentials && !ca) return undefined;

  const base: typeof fetch = ca ? fetchWithCa(ca) : fetch;
  return (input, init) => {
    const sendCredentials = hasCredentials && (!credentialOrigin || urlOf(input).origin === credentialOrigin);
    const merged = new Headers(init?.headers);
    if (sendCredentials) credentials.forEach((value, name) => merged.set(name, value));
    return base(input, { ...init, headers: merged, redirect: 'error' });
  };
}

/**
 * The MCP server's `fetch`, from SPARKFORENSICS_SHS_HEADERS (one `name:value` per line),
 * SPARKFORENSICS_SHS_BEARER_TOKEN, SPARKFORENSICS_SHS_BASIC_AUTH (`user:password`) and
 * SPARKFORENSICS_SHS_CA_FILE. Headers and credentials go only to the default History Server, so a tool call that names another server cannot collect them.
 */
export function shsFetchFromEnv(env: NodeJS.ProcessEnv, defaultShsBaseUrl?: string): typeof fetch | undefined {
  const headers = (env.SPARKFORENSICS_SHS_HEADERS ?? '').split(/\r?\n/).filter((line) => line.trim());
  const bearerToken = env.SPARKFORENSICS_SHS_BEARER_TOKEN?.trim() || undefined;
  const basicCredentials = env.SPARKFORENSICS_SHS_BASIC_AUTH?.trim() || undefined;
  const caFile = env.SPARKFORENSICS_SHS_CA_FILE?.trim() || undefined;
  let credentialOrigin: string | undefined;
  if (headers.length > 0 || bearerToken || basicCredentials) {
    const normalized = defaultShsBaseUrl ? normalizeBaseUrl(defaultShsBaseUrl) : null;
    if (!normalized) {
      throw new Error('SPARKFORENSICS_SHS_HEADERS, SPARKFORENSICS_SHS_BEARER_TOKEN and SPARKFORENSICS_SHS_BASIC_AUTH need a valid --shs-base-url or SPARKFORENSICS_SHS_BASE_URL: they are sent to that server only.');
    }
    credentialOrigin = new URL(normalized).origin;
  }
  return buildShsFetch({ headers, bearerToken, basicCredentials, caFile, credentialOrigin });
}
