import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:https';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { strToU8, zipSync } from '@sparkforensics/core/export';

/**
 * A History Server double behind HTTPS with a certificate from a CA generated here, answering only
 * requests that carry `Authorization: Bearer <token>`, or that `authorize` accepts. Serves the application list and one event
 * log. Needs the openssl binary.
 * @param {{
 *   token?: string, appId: string, ndjson: string,
 *   authorize?: (headers: import('node:http').IncomingHttpHeaders) => boolean,
 * }} options
 */
export async function startSecuredShs({ token, appId, ndjson, authorize = (headers) => headers.authorization === `Bearer ${token}` }) {
  const dir = mkdtempSync(join(tmpdir(), 'secured-shs-'));
  const openssl = (/** @type {string[]} */ ...args) => execFileSync('openssl', args, { cwd: dir, stdio: 'pipe' });
  openssl('req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1', '-subj', '/CN=Test CA', '-keyout', 'ca.key', '-out', 'ca.pem');
  openssl('req', '-newkey', 'rsa:2048', '-nodes', '-subj', '/CN=localhost', '-keyout', 'server.key', '-out', 'server.csr');
  writeFileSync(join(dir, 'ext.cnf'), 'subjectAltName=DNS:localhost,IP:127.0.0.1\nbasicConstraints=CA:FALSE\n');
  openssl('x509', '-req', '-in', 'server.csr', '-CA', 'ca.pem', '-CAkey', 'ca.key', '-CAcreateserial', '-days', '1', '-extfile', 'ext.cnf', '-out', 'server.pem');

  /** @type {string[]} */
  const authorizations = [];
  const server = createServer({ key: readFileSync(join(dir, 'server.key')), cert: readFileSync(join(dir, 'server.pem')) }, (req, res) => {
    authorizations.push(String(req.headers.authorization));
    if (!authorize(req.headers)) {
      res.writeHead(401).end('unauthorized');
    } else if (req.url === '/api/v1/applications') {
      res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify([
        { id: appId, name: 'secured-app', attempts: [{ startTime: '2026-01-01T00:00:00.000GMT', completed: true }] },
      ]));
    } else if (req.url === `/api/v1/applications/${appId}`) {
      res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ id: appId, attempts: [{}] }));
    } else if (req.url === `/api/v1/applications/${appId}/logs`) {
      res.writeHead(200).end(zipSync({ eventlog: strToU8(ndjson) }));
    } else {
      res.writeHead(404).end();
    }
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(undefined)));
  const { port } = /** @type {import('node:net').AddressInfo} */ (server.address());
  return {
    baseUrl: `https://localhost:${port}/`,
    caFile: join(dir, 'ca.pem'),
    authorizations,
    close: async () => {
      await new Promise((resolve) => server.close(() => resolve(undefined)));
      rmSync(dir, { recursive: true, force: true });
    },
  };
}
