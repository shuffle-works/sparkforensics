// Plain JS: scripts/vendor-core.mjs copies it byte-for-byte into vendor-core/, so this file exists
// at both vendor-core/load-vendored.js (published) and core/src/load-vendored.js (dev). Each
// package's bin locates load-node-core.js (the core/src copy when it exists, so the staleness check
// below is always current code), which loads node.ts through the exports below, so the resolution
// logic lives in one place.
import { createHash } from 'node:crypto';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { pathToFileURL } from 'node:url';

// Written into vendor-core/ by scripts/vendor-core.mjs: the coreSourceHash of the core/src it was
// built from, so a monorepo run can tell a leftover vendored copy from a current one.
export const SOURCE_HASH_FILE = 'core-source-hash.txt';

// Written into dist-export/ by vite.export.config.ts (and so into the CLI's export-template/): the
// exportSourceHash it was built from. It is not part of an exported dashboard.
export const EXPORT_SOURCE_HASH_FILE = 'export-source-hash.txt';

// What vite.export.config.ts builds dist-export/ from, besides core/src.
const EXPORT_SOURCES = ['index.export.html', 'vite.export.config.ts', 'src', 'public'];

// docs-content/ is generated from a pinned upstream commit, not analysis code.
const UNHASHED_TOP_LEVEL = new Set(['docs-content']);

/**
 * A content hash of every analysis source file under core/src (paths and bytes, sorted).
 * @param {string} coreSrcDir
 */
export function coreSourceHash(coreSrcDir) {
  const hash = createHash('sha256');
  hashDir(hash, coreSrcDir, coreSrcDir, UNHASHED_TOP_LEVEL);
  return hash.digest('hex');
}

/**
 * @param {import('node:crypto').Hash} hash
 * @param {string} root
 * @param {string} path
 */
function hashFile(hash, root, path) {
  hash.update(`${relative(root, path)}\0`).update(readFileSync(path)).update('\0');
}

/**
 * @param {import('node:crypto').Hash} hash
 * @param {string} root
 * @param {string} dir
 * @param {Set<string>} [skip] names left out of `dir` itself
 */
function hashDir(hash, root, dir, skip) {
  const entries = readdirSync(dir, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  for (const entry of entries) {
    if (skip?.has(entry.name)) continue;
    const path = join(dir, entry.name);
    if (entry.isDirectory()) hashDir(hash, root, path);
    else if (entry.isFile()) hashFile(hash, root, path);
  }
}

/**
 * A content hash of the sources the HTML export template is built from.
 * @param {string} repoRoot
 */
export function exportSourceHash(repoRoot) {
  const hash = createHash('sha256').update(coreSourceHash(join(repoRoot, 'packages', 'core', 'src')));
  for (const source of EXPORT_SOURCES) {
    const path = join(repoRoot, source);
    if (!existsSync(path)) continue;
    if (statSync(path).isDirectory()) hashDir(hash, repoRoot, path);
    else hashFile(hash, repoRoot, path);
  }
  return hash.digest('hex');
}

/** @param {string} path @returns {string | null} */
function readStamp(path) {
  return existsSync(path) ? readFileSync(path, 'utf8').trim() : null;
}

// An installed package has no sibling core/src, so nothing to compare a build against.
/** @param {string} pkgDir */
function isCheckout(pkgDir) {
  return existsSync(join(pkgDir, '..', 'core', 'src', 'load-vendored.js'));
}

/**
 * The HTML export template `--export-html` copies: the packed export-template/, else the checkout's
 * dist-export/. In a checkout, a template built from older sources is reported on stderr, and a
 * current dist-export/ replaces a stale export-template/.
 * @param {string} pkgDir
 */
export function resolveExportTemplate(pkgDir) {
  const packed = join(pkgDir, 'export-template');
  const repoRoot = join(pkgDir, '..', '..');
  const built = join(repoRoot, 'dist-export');
  const template = existsSync(packed) ? packed : built;
  if (!isCheckout(pkgDir) || !existsSync(template)) return template;

  const hash = exportSourceHash(repoRoot);
  const isCurrent = (/** @type {string} */ dir) => readStamp(join(dir, EXPORT_SOURCE_HASH_FILE)) === hash;
  if (isCurrent(template)) return template;
  const stale = `sparkforensics: ${template} was built from older sources`;
  if (template === packed && isCurrent(built)) {
    process.stderr.write(`${stale}. Using ${built} instead; rebuild it with \`node scripts/vendor-export-template.mjs\` or delete it.\n`);
    return built;
  }
  const rebuild = template === packed ? 'node scripts/vendor-export-template.mjs' : 'npm run build:export';
  process.stderr.write(`${stale}, so the export runs outdated analysis code. Rebuild it with \`${rebuild}\`.\n`);
  return template;
}

// One decision per package per process, so the hash runs and the warning prints once.
const useVendoredByPkg = new Map();

// A published install has only vendor-core/. In the monorepo, vendor-core/ is a leftover from a
// local `npm pack` (it is rebuilt only at prepack), so it is used only while it still matches
// core/src; otherwise the run says so on stderr and loads core/src, rather than silently running
// outdated detectors.
/** @param {string} pkgDir */
function useVendored(pkgDir) {
  if (useVendoredByPkg.has(pkgDir)) return useVendoredByPkg.get(pkgDir);
  const vendorDir = join(pkgDir, 'vendor-core');
  const srcDir = join(pkgDir, '..', 'core', 'src');
  let use = existsSync(vendorDir);
  if (use && isCheckout(pkgDir)) {
    if (readStamp(join(vendorDir, SOURCE_HASH_FILE)) !== coreSourceHash(srcDir)) {
      process.stderr.write(
        `sparkforensics: ${vendorDir} was built from older packages/core sources, so it would run outdated analysis. `
        + `Using packages/core/src instead; rebuild it with \`node scripts/vendor-core.mjs ${pkgDir}\` or delete it.\n`,
      );
      use = false;
    }
  }
  useVendoredByPkg.set(pkgDir, use);
  return use;
}

// moduleName is a path relative to core/src without extension, e.g. 'cli/collect-run'. Pass
// srcExt: 'js' for modules already plain JS in core/src (e.g. 'proxy') rather than TypeScript.
/**
 * @param {string} pkgDir
 * @param {string} moduleName
 * @param {{ srcExt?: string }} [opts]
 */
export function resolveVendored(pkgDir, moduleName, { srcExt = 'ts' } = {}) {
  const vendored = join(pkgDir, 'vendor-core', `${moduleName}.js`);
  return useVendored(pkgDir) && existsSync(vendored) ? vendored : join(pkgDir, '..', 'core', 'src', `${moduleName}.${srcExt}`);
}

/** The build id of the core this package runs: the stamped source hash of its vendor-core/ when
 * that copy is in use, else the hash of core/src computed now. The same `coreSourceHash` the web
 * build stamps into its bundle, so equal ids mean the same analysis code. 'dev' when neither
 * exists.
 * @param {string} pkgDir
 */
export function coreBuildId(pkgDir) {
  if (useVendored(pkgDir)) {
    const stampPath = join(pkgDir, 'vendor-core', SOURCE_HASH_FILE);
    if (existsSync(stampPath)) return readFileSync(stampPath, 'utf8').trim();
  }
  const srcDir = join(pkgDir, '..', 'core', 'src');
  return existsSync(srcDir) ? coreSourceHash(srcDir) : 'dev';
}

/**
 * @param {string} pkgDir
 * @param {string} moduleName
 * @param {{ srcExt?: string }} [opts]
 */
export async function loadVendored(pkgDir, moduleName, opts) {
  return import(pathToFileURL(resolveVendored(pkgDir, moduleName, opts)).href);
}
