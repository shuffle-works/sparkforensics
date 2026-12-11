import { describe, it, expect, beforeAll, afterAll, afterEach } from 'vitest';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { denyNetwork } from '../../../tests/helpers/deny-network.js';
import { startSecuredShs } from '../../../tests/helpers/secured-shs.js';
import { packAndInstall, installedPackageNames } from '../../../tests/helpers/pack-and-install.js';
import { MCP_TOOL_NAMES } from '../../core/src/mcp-server-factory.ts';

const execFileAsync = promisify(execFile);

const packageDir = process.cwd();
/** @type {string[]} */
const cleanupDirs = [];
/** @type {string} */
let binPath;
/** @type {Client | undefined} */
let client;

/**
 * Typed view of a tool result's structuredContent, which the SDK declares unknown.
 * @template [T=Record<string, unknown>]
 * @param {Record<string, unknown>} result
 * @returns {T}
 */
function structured(result) {
  return /** @type {T} */ (result.structuredContent);
}

// Packed and installed once for the whole suite, not per test: each pack+install
// redoes a full tarball build and npm install.
beforeAll(() => {
  binPath = packAndInstall(packageDir, 'sparkforensics-mcp', cleanupDirs);
}, 30000);

afterEach(async () => {
  if (client) await client.close();
  client = undefined;
});

afterAll(() => {
  rmSync(join(packageDir, 'vendor-core'), { recursive: true, force: true });
  for (const dir of cleanupDirs) rmSync(dir, { recursive: true, force: true });
});

describe('published sparkforensics-mcp stdio bin entrypoint', () => {
  it('installs with no dependencies and ships the license notices of what it bundles', () => {
    expect(installedPackageNames(binPath)).toEqual(['sparkforensics-mcp']);
    const licenses = readFileSync(join(dirname(dirname(binPath)), 'sparkforensics-mcp', 'THIRD-PARTY-LICENSES.txt'), 'utf8');
    expect(licenses).toMatch(/^zod@\S+ \(MIT\)$/m);
    expect(licenses).toMatch(/^@modelcontextprotocol\/sdk@\S+ \(MIT\)$/m);
  });

  it('starts and lists every tool over stdio via the installed .bin symlink', async () => {
    const transport = new StdioClientTransport({ command: binPath, args: [] });
    client = new Client({ name: 'test-client', version: '1.0.0' });
    await client.connect(transport);
    const { tools } = await client.listTools();
    expect(tools.map((t) => t.name).sort()).toEqual([...MCP_TOOL_NAMES].sort());
  }, 30000);

  it('reports its package version in the handshake and as the generator of a diagnosis', async () => {
    const { name, version } = JSON.parse(readFileSync(join(packageDir, 'package.json'), 'utf8'));
    const dir = mkdtempSync(join(tmpdir(), 'sparkforensics-mcp-'));
    cleanupDirs.push(dir);
    const path = join(dir, 'eventlog');
    writeFileSync(path,
      '{"Event":"SparkListenerApplicationStart","App ID":"app-1","App Name":"t","Timestamp":0}\n'
      + '{"Event":"SparkListenerApplicationEnd","Timestamp":100}\n');
    const transport = new StdioClientTransport({ command: binPath, args: [] });
    client = new Client({ name: 'test-client', version: '1.0.0' });
    await client.connect(transport);
    expect(client.getServerVersion()).toMatchObject({ version });
    const result = await client.callTool({ name: 'diagnose_run', arguments: { source: { path } } });
    expect(structured(result).generator).toEqual({ name, version, buildId: expect.any(String) });
    expect(structured(result).app).toEqual({ id: 'app-1', attemptId: null });
  }, 30000);

  it('surfaces run-not-found as isError with structuredContent.code', async () => {
    const transport = new StdioClientTransport({ command: binPath, args: [] });
    client = new Client({ name: 'test-client', version: '1.0.0' });
    await client.connect(transport);
    // listTools makes the SDK client check every later result against the tool's outputSchema.
    await client.listTools();
    const result = await client.callTool({ name: 'diagnose_run', arguments: { runId: 'nonexistent' } });
    expect(result.isError).toBe(true);
    expect(structured(result).code).toBe('run-not-found');
  }, 30000);

  it('diagnose_run reports checks an incomplete log could not run as notRunChecks, not clean', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'sparkforensics-mcp-'));
    cleanupDirs.push(dir);
    const path = join(dir, 'eventlog');
    // No stage and no ApplicationEnd: the per-stage and run-span checks have nothing to measure.
    writeFileSync(path, [
      { Event: 'SparkListenerLogStart', 'Spark Version': '3.4.0' },
      { Event: 'SparkListenerApplicationStart', 'App Name': 'test', 'App ID': 'application_0000000000000_0001', Timestamp: 0, User: 'u' },
    ].map((e) => JSON.stringify(e)).join('\n') + '\n');
    const transport = new StdioClientTransport({ command: binPath, args: [] });
    client = new Client({ name: 'test-client', version: '1.0.0' });
    await client.connect(transport);
    const result = await client.callTool({ name: 'diagnose_run', arguments: { source: { path }, include: ['summary'], view: 'full' } });
    expect(result.isError).toBeFalsy();
    /** @type {{ notRunChecks: { type: string, reason: string }[], cleanChecks: { type: string }[], summary: { clean: boolean }, verdict: { title: string } }} */
    const { notRunChecks, cleanChecks, summary, verdict } = structured(result);
    const notRun = new Map(notRunChecks.map((c) => [c.type, c.reason]));
    expect(notRun.get('skew')).toMatch(/No stage in this log recorded an end/);
    expect(notRun.get('utilization')).toMatch(/no end-of-run record/);
    expect(cleanChecks.map((c) => c.type)).not.toContain('skew');
    expect(summary.clean).toBe(false);
    expect(verdict.title).toBe('This log looks incomplete, so results cover only part of the run');
    const runSummary = await client.callTool({ name: 'get_run_summary', arguments: { source: { path } } });
    expect(structured(runSummary)).toMatchObject({ runComplete: false, failedJobs: 0, totalJobs: 0, failureReason: null, failureReasonStageId: null });
    expect(structured(runSummary).runShape).toEqual({
      wallClockMs: null, efficiencyPct: null, unusedCoreTimePct: null, efficiencyFlag: null, unusedCoreTimeFlag: null, etlPhasesMs: null, peakBusyCores: null,
    });
  }, 30000);

  it('get_finding_documentation returns detection reference doc content for a finding type', async () => {
    const transport = new StdioClientTransport({ command: binPath, args: [] });
    client = new Client({ name: 'test-client', version: '1.0.0' });
    await client.connect(transport);
    const result = await client.callTool({ name: 'get_finding_documentation', arguments: { type: 'skew' } });
    expect(result.isError).toBeFalsy();
    /** @type {{ detectionDoc: { content: string } }} */
    const { detectionDoc } = structured(result);
    expect(detectionDoc.content.length).toBeGreaterThan(0);
  }, 30000);

  it('get_reference_doc returns chapter markdown by anchor', async () => {
    const transport = new StdioClientTransport({ command: binPath, args: [] });
    client = new Client({ name: 'test-client', version: '1.0.0' });
    await client.connect(transport);
    const result = await client.callTool({ name: 'get_reference_doc', arguments: { anchor: '#joins' } });
    expect(result.isError).toBeFalsy();
    /** @type {{ anchor: string, content: string }} */
    const { anchor, content } = structured(result);
    expect(anchor).toBe('joins');
    expect(content.length).toBeGreaterThan(0);
  }, 30000);

  it('prints usage on --help instead of starting the stdio server', async () => {
    const { stderr } = await execFileAsync(binPath, ['--help']);
    expect(stderr).toMatch(/Usage: sparkforensics-mcp/);
  }, 10000);

  it('--help lists exactly the tools the server registers', async () => {
    const { stderr } = await execFileAsync(binPath, ['--help']);
    const transport = new StdioClientTransport({ command: binPath, args: [] });
    client = new Client({ name: 'test-client', version: '1.0.0' });
    await client.connect(transport);
    const { tools } = await client.listTools();
    const listed = stderr.match(/exposes (\d+) tools[^:]*:\s*([^.]+)\./);
    expect(listed).not.toBeNull();
    if (!listed) throw new Error('--help output lists no tools');
    const helpNames = listed[2].split(',').map((name) => name.trim());
    expect(Number(listed[1])).toBe(tools.length);
    expect(helpNames.sort()).toEqual(tools.map((t) => t.name).sort());
  }, 30000);
  it.each([['--threshold'], ['--bogus'], ['--thresholds']])('refuses to start with a usage error for %s', async (...args) => {
    const refused = await execFileAsync(binPath, args).catch((e) => e);
    expect(refused.code).toBe(2);
    expect(refused.stderr).toMatch(/Usage: sparkforensics-mcp/);
  }, 10000);
  it('--shs-base-url and SPARKFORENSICS_SHS_BASE_URL give source and list_runs a default History Server', async () => {
    const appId = 'application_0000000000000_0001';
    // Nothing listens on port 1: a call that reaches the default server fails on the fetch, not on input validation.
    for (const { args, env } of [
      { args: ['--shs-base-url', 'http://127.0.0.1:1'], env: {} },
      { args: [], env: { SPARKFORENSICS_SHS_BASE_URL: 'http://127.0.0.1:1' } },
    ]) {
      const transport = new StdioClientTransport({ command: binPath, args, env: { ...process.env, ...env } });
      client = new Client({ name: 'test-client', version: '1.0.0' });
      await client.connect(transport);
      const result = await client.callTool({ name: 'get_run_summary', arguments: { source: { appId } } });
      expect(/** @type {{ text: string }[]} */ (result.content)[0].text).toMatch(/SHS fetch failed/);
      await client.close();
    }
  }, 30000);
  it('--thresholds tunes every tool, and an invalid file stops the server from starting', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'sparkforensics-mcp-'));
    cleanupDirs.push(dir);
    const invalid = join(dir, 'invalid.json');
    writeFileSync(invalid, JSON.stringify({ skew: { ratioWarn: -1 } }));
    const refused = await execFileAsync(binPath, ['--thresholds', invalid]).catch((e) => e);
    expect(refused.code).toBe(2);
    expect(refused.stderr).toContain('"skew.ratioWarn" must be a non-negative number');

    const valid = join(dir, 'thresholds.json');
    writeFileSync(valid, JSON.stringify({ skew: { ratioWarn: 5 } }));
    const path = join(dir, 'eventlog');
    writeFileSync(path, [
      { Event: 'SparkListenerApplicationStart', 'App Name': 'test', 'App ID': 'application_0000000000000_0001', Timestamp: 0, User: 'u' },
      { Event: 'SparkListenerApplicationEnd', Timestamp: 100 },
    ].map((e) => JSON.stringify(e)).join('\n') + '\n');
    const transport = new StdioClientTransport({ command: binPath, args: ['--thresholds', valid] });
    client = new Client({ name: 'test-client', version: '1.0.0' });
    await client.connect(transport);
    const result = await client.callTool({ name: 'diagnose_run', arguments: { source: { path } } });
    expect(structured(result).tunedThresholds).toEqual({ skew: { ratioWarn: { value: 5, default: 3 } } });
  }, 30000);
});

describe('sparkforensics-mcp with a log path', () => {
  it('makes no network call', async () => {
    const guard = denyNetwork();
    try {
      const transport = new StdioClientTransport({ command: binPath, args: [], env: /** @type {Record<string, string>} */ ({ ...process.env, ...guard.env }) });
      client = new Client({ name: 'test-client', version: '1.0.0' });
      await client.connect(transport);
      const path = join(process.cwd(), '..', 'core', 'test', 'fixtures', 'synthetic', 'stage-slowness.ndjson');
      const result = await client.callTool({ name: 'diagnose_run', arguments: { source: { path } } });
      expect(result.isError).toBeFalsy();
      expect(structured(result).app).toBeDefined();
      expect(guard.attempts()).toEqual([]);
    } finally {
      guard.cleanup();
    }
  }, 30000);
});

describe('sparkforensics-mcp with a secured History Server', () => {
  const token = 'mcp-token-0123456789-secret';
  const appId = 'application_0000000000000_0001';
  const ndjson = `{"Event":"SparkListenerApplicationStart","App ID":"${appId}","App Name":"t","Timestamp":0}\n{"Event":"SparkListenerApplicationEnd","Timestamp":100}\n`;
  /** @type {Awaited<ReturnType<typeof startSecuredShs>>} */
  let shs;
  beforeAll(async () => { shs = await startSecuredShs({ token, appId, ndjson }); });
  afterAll(async () => { await shs.close(); });

  /** @param {Record<string, string>} extraEnv */
  async function connect(extraEnv) {
    const transport = new StdioClientTransport({
      command: binPath, args: ['--shs-base-url', shs.baseUrl], env: /** @type {Record<string, string>} */ ({ ...process.env, ...extraEnv }),
    });
    client = new Client({ name: 'test-client', version: '1.0.0' });
    await client.connect(transport);
    return client;
  }

  it('reads the token and CA from its environment, and returns neither', async () => {
    const mcp = await connect({ SPARKFORENSICS_SHS_BEARER_TOKEN: token, SPARKFORENSICS_SHS_CA_FILE: shs.caFile });
    const listed = await mcp.callTool({ name: 'list_runs', arguments: {} });
    expect(listed.isError).toBeFalsy();
    const diagnosed = await mcp.callTool({ name: 'diagnose_run', arguments: { source: { appId } } });
    expect(diagnosed.isError).toBeFalsy();
    expect(JSON.stringify([listed, diagnosed])).not.toContain(token);
  }, 30000);

  it('fails with a code and no token when the CA is not trusted', async () => {
    const mcp = await connect({ SPARKFORENSICS_SHS_BEARER_TOKEN: token });
    const result = await mcp.callTool({ name: 'list_runs', arguments: {} });
    expect(result.isError).toBe(true);
    expect(JSON.stringify(result)).not.toContain(token);
  }, 30000);

  it('refuses to start with a token and no default History Server', async () => {
    const { stderr } = await execFileAsync(binPath, [], { env: { ...process.env, SPARKFORENSICS_SHS_BEARER_TOKEN: token }, timeout: 15000 })
      .catch((e) => e);
    expect(stderr).toContain('SPARKFORENSICS_SHS_BEARER_TOKEN');
    expect(stderr).not.toContain(token);
  }, 30000);
});
