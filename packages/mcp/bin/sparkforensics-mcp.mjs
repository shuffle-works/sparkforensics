#!/usr/bin/env node
import { existsSync, readFileSync } from 'node:fs';
import { parseArgs } from 'node:util';
import { join, dirname } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const binDir = dirname(fileURLToPath(import.meta.url));
const pkgDir = dirname(binDir);

// Core loading (vendor-core/ vs core/src): docs-site/contributor-guide/development-setup.md, "Generated and vendored files".
const srcBootstrap = join(pkgDir, '..', 'core', 'src', 'load-node-core.js');
const bootstrapPath = existsSync(srcBootstrap) ? srcBootstrap : join(pkgDir, 'vendor-core', 'load-node-core.js');
const { loadNodeCore } = await import(pathToFileURL(bootstrapPath).href);
const { core, buildId: coreBuildId } = await loadNodeCore(pkgDir);
const { loadThresholdOverrides, loadMcpServerFactory, shsFetchFromEnv } = /** @type {typeof import('../../core/src/node.ts')} */ (core);

// The provenance stamp every report carries: this package's name and version, and the build id of
// the core it loaded (vendor-core/'s stamp or core/src's hash). It is also the handshake version.
function generatorInfo() {
  const { name, version } = JSON.parse(readFileSync(join(pkgDir, 'package.json'), 'utf8'));
  return { name, version, buildId: coreBuildId };
}

async function loadCreateMcpServer() {
  return (await loadMcpServerFactory()).createMcpServer;
}

/**
 * `_registeredTools` is private in the SDK's typings but is the registry --help reads; this types
 * only that one field, with no change to the runtime access.
 * @param {import('@modelcontextprotocol/sdk/server/mcp.js').McpServer} server
 * @returns {Record<string, unknown>}
 */
function toolRegistry(server) {
  return /** @type {{ _registeredTools: Record<string, unknown> }} */ (/** @type {unknown} */ (server))._registeredTools;
}

// Tool names come from the server the bin actually builds, so --help can't drift
// from the registered set. Building the server registers tools only: no transport,
// no I/O. _registeredTools is the SDK's registry; the MCP package test checks that
// this list matches what listTools reports.
/** @param {string[]} toolNames */
function usage(toolNames) {
  return `Usage: sparkforensics-mcp [--thresholds <file>] [--shs-base-url <url>]

Starts the SparkForensics MCP server, speaking the MCP protocol over
stdio. Point an MCP client (Claude Desktop, Claude Code, etc.) at this
command; it exposes ${toolNames.length} tools for diagnosing Apache Spark event logs:
${toolNames.join(', ')}.

  --thresholds <file>  Run every tool's detectors with the threshold overrides in
                       this JSON file ({"<detector>": {"<threshold>": value}}).
                       Findings a tuned detector produces carry tunedThresholds.
                       An unreadable or invalid file stops the server from starting.
  --shs-base-url <url> Default Spark History Server for a source or list_runs call that
                       gives no shsBaseUrl. Defaults to $SPARKFORENSICS_SHS_BASE_URL.

Environment for a secured History Server (the MCP client never sees these values):
  SPARKFORENSICS_SHS_BEARER_TOKEN  Sent as "Authorization: Bearer <token>".
  SPARKFORENSICS_SHS_BASIC_AUTH    user:password, sent as "Authorization: Basic <base64>".
  SPARKFORENSICS_SHS_HEADERS       Extra headers, one name:value per line.
  SPARKFORENSICS_SHS_CA_FILE       PEM file with a certificate authority to trust.
The token and headers go only to the default History Server, so they need --shs-base-url.

See https://shuffle-works.github.io/sparkforensics/docs/user-guide/mcp-tools for every tool and its parameters.
`;
}

async function main() {
  // Strict: an unknown flag (a typo such as --threshold) is a usage error, never a server that
  // silently runs with default thresholds. Stray positional arguments are ignored.
  let values;
  try {
    ({ values } = parseArgs({
      args: process.argv.slice(2), allowPositionals: true,
      options: { thresholds: { type: 'string' }, 'shs-base-url': { type: 'string' }, help: { type: 'boolean', short: 'h' } },
    }));
  } catch (e) {
    const parseError = /** @type {{ code?: string, message: string } | null | undefined} */ (e);
    if (!parseError?.code?.startsWith('ERR_PARSE_ARGS_')) throw e;
    const createMcpServer = await loadCreateMcpServer();
    process.stderr.write(`${parseError.message}\n${usage(Object.keys(toolRegistry(createMcpServer())))}`);
    process.exitCode = 2;
    return;
  }
  if (values.help) {
    const createMcpServer = await loadCreateMcpServer();
    process.stderr.write(usage(Object.keys(toolRegistry(createMcpServer()))));
    return;
  }
  let thresholds;
  if (values.thresholds !== undefined) {
    // Refuse to start rather than serve default-threshold results the user meant to change.
    try {
      thresholds = loadThresholdOverrides(values.thresholds);
    } catch (e) {
      process.stderr.write(`--thresholds: ${/** @type {Error} */ (e).message}\n`);
      process.exitCode = 2;
      return;
    }
  }
  const { createMcpServer, StdioServerTransport } = await loadMcpServerFactory();
  const defaultShsBaseUrl = values['shs-base-url'] ?? process.env.SPARKFORENSICS_SHS_BASE_URL;
  let shsFetch;
  try {
    shsFetch = shsFetchFromEnv(process.env, defaultShsBaseUrl);
  } catch (e) {
    process.stderr.write(`${/** @type {Error} */ (e).message}\n`);
    process.exitCode = 2;
    return;
  }
  const server = createMcpServer({ thresholds, generator: generatorInfo(), defaultShsBaseUrl, shsFetch });
  const transport = new StdioServerTransport();
  await server.connect(transport);
}

await main();
