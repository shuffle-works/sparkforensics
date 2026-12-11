import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DETECTORS } from '../packages/core/src/detectors.ts';
import { detectorCatalog } from '../packages/core/src/detector-catalog.ts';
import { DieError, ensureTuningDocs } from './fetch-tuning-docs.mjs';

// Detector -> doc-anchor coverage contract: every detector docAnchor must
// resolve to a real nav-index.json entry (else a dead deep-link), and every
// Detector Catalog anchor should have a detector (else an orphaned page).
// Guide/glossary/reference anchors are excluded from the orphan side; only
// Detector Catalog entries are meant to be 1:1 with a detector.
//
// These sub-anchors live inside a manifest entry's page, not as their own
// entries, so nav-index has no record for them; a detector pointing at one is
// not a dead link.
const KNOWN_SUB_ANCHORS = new Set([
  'bottleneck-stage-shape',
  'bottleneck-stage-slowness',
  'bottleneck-partition-sizing',
  'bottleneck-speculation-waste',
  'bottleneck-core-locality',
  'bottleneck-caching-opportunity',
  'bottleneck-autoscaling-churn',
  'bottleneck-cache-utilization',
  'config-shuffle-service',
  'config-autoscale-bounds',
  'config-serializer',
  'config-memory-overhead',
]);

/**
 * @param {readonly { docAnchor?: string }[]} detectors
 * @param {readonly { anchor: string, section: string }[]} anchors
 */
export function computeDocAnchorCoverage(detectors, anchors) {
  const anchorIds = new Set(anchors.map((a) => a.anchor));
  const detectorAnchors = new Set(
    /** @type {string[]} */ (detectors.map((d) => d.docAnchor).filter(Boolean)).map((a) => a.replace(/^#/, '')),
  );

  const deadLinks = [...detectorAnchors]
    .filter((a) => !anchorIds.has(a) && !KNOWN_SUB_ANCHORS.has(a))
    .sort();
  const orphaned = anchors
    .filter((a) => a.section === 'Detector Catalog' && !detectorAnchors.has(a.anchor))
    .map((a) => a.anchor)
    .sort();

  return { deadLinks, orphaned };
}

// Stamp drift is reported as warnings until the reference stamps every detector page.
// Set to true to make the checks below fail the run.
export const FAIL_ON_STAMP_DRIFT = false;

/**
 * Compares detector versions with the "reviewed against detector version" stamps that
 * reference pages carry in their `detectors` map (anchors.json mirrors the manifest).
 * A detector with several stamps counts as reviewed at the highest one.
 * @param {readonly { type: string, version: number }[]} catalog
 * @param {readonly { anchor: string, detectors?: Record<string, number> }[]} anchors
 */
export function computeDetectorStampDrift(catalog, anchors) {
  const stamped = new Map(); // type -> { version, anchor } for the highest stamp
  for (const entry of anchors) {
    for (const [type, version] of Object.entries(entry.detectors ?? {})) {
      if (version > (stamped.get(type)?.version ?? -1)) stamped.set(type, { version, anchor: entry.anchor });
    }
  }
  // A type can have several catalog rows; its version is the highest.
  const versions = new Map();
  for (const d of catalog) versions.set(d.type, Math.max(d.version, versions.get(d.type) ?? 0));
  const types = [...versions.keys()].sort();
  const unstamped = types.filter((t) => !stamped.has(t));
  const stale = types
    .filter((t) => stamped.has(t) && versions.get(t) > stamped.get(t).version)
    .map((t) => ({ type: t, version: versions.get(t), stamp: stamped.get(t).version, anchor: stamped.get(t).anchor }));
  return { unstamped, stale, total: types.length };
}

// A key is not preceded by a word character or dot (so class names such as
// org.apache.spark.serializer.X are skipped), and not followed by more key text or `(`
// (so spark.executor.memory does not match inside spark.executor.memoryOverhead, and
// spark.sql(...) is a call, not a key). spark.conf.* is the runtime config API, not a key.
// In detector sources a quoted string ending in a dot, such as 'spark.sql.adaptive.', is a
// key prefix, not a key.
const KEY_START = String.raw`(?<![\w.])`;
const KEY_END = String.raw`(?![\w(]|\.\w)`;
const SPARK_KEY = new RegExp(
  `${KEY_START}spark\\.(?!conf\\.)[A-Za-z][A-Za-z0-9_.]*[A-Za-z0-9]${KEY_END}(?!\\.['"\`])`,
  'g',
);

/**
 * Every spark.* key named in the given detector sources.
 * @param {readonly string[]} sources
 * @returns {string[]}
 */
export function collectSparkKeys(sources) {
  return [...new Set(sources.flatMap((text) => text.match(SPARK_KEY) ?? []))].sort();
}

/**
 * Keys that appear nowhere in the reference text.
 * @param {readonly string[]} keys
 * @param {string} referenceText
 * @returns {string[]}
 */
export function findUnreferencedSparkKeys(keys, referenceText) {
  return keys.filter((key) => !new RegExp(`${KEY_START}${key.replaceAll('.', '\\.')}${KEY_END}`).test(referenceText));
}

/**
 * Text of every file under `dir` whose name ends in one of `extensions`.
 * @param {string} dir
 * @param {readonly string[]} extensions
 * @returns {string[]}
 */
function readTree(dir, extensions) {
  return readdirSync(dir, { withFileTypes: true, recursive: true })
    .filter((e) => e.isFile() && extensions.some((x) => e.name.endsWith(x)))
    .map((e) => readFileSync(join(e.parentPath, e.name), 'utf8'));
}

export function isDirectExecution(scriptPath = process.argv[1], moduleUrl = import.meta.url) {
  return Boolean(scriptPath) && resolve(scriptPath) === fileURLToPath(moduleUrl);
}

/**
 * Prints the stamp and spark.* key warnings; returns how many there were.
 * @param {string} root
 * @param {readonly { anchor: string, detectors?: Record<string, number> }[]} anchors
 * @returns {number}
 */
function reportStampDrift(root, anchors) {
  const pin = JSON.parse(readFileSync(join(root, 'packages/core/src/docs-content/upstream.json'), 'utf8')).commit;
  const reference = `reference ${pin.slice(0, 7)}`;
  const { unstamped, stale, total } = computeDetectorStampDrift(detectorCatalog(), anchors);
  const detectorsDir = join(root, 'packages/core/src/detectors');
  const keys = collectSparkKeys(readTree(detectorsDir, ['.ts']));
  const docs = join(root, 'packages/core/src/docs-content');
  const referenceText = [...readTree(join(docs, 'chapters'), ['.md']), ...readTree(join(docs, 'tuning'), ['.md'])].join('\n');
  const missingKeys = findUnreferencedSparkKeys(keys, referenceText);

  const level = FAIL_ON_STAMP_DRIFT ? 'error' : 'warning';
  const lines = [
    ...stale.map((s) => `detector ${s.type} is at version ${s.version}, page #${s.anchor} was reviewed at ${s.stamp} (+${s.version - s.stamp}); ${reference}`),
    ...(unstamped.length === total
      ? [`no reference page stamps a detector version; ${reference}`]
      : unstamped.map((t) => `detector ${t} is stamped by no reference page; ${reference}`)),
    ...missingKeys.map((k) => `${k} is read or recommended by a detector but absent from the reference content; ${reference}`),
  ];
  // On GitHub Actions each line becomes an annotation, so it shows on the run summary.
  const prefix = process.env.GITHUB_ACTIONS === 'true' ? `::${level} title=Tuning reference drift::` : `doc-anchor coverage ${level}: `;
  for (const line of lines) console.warn(`${prefix}${line}`);
  return lines.length;
}

// CLI entry: same report as tests/doc-anchor-coverage.test.js but exit-coded.
// A maintainer health check, not part of `npm test` (that test stays warn-only;
// detector<->anchor drift must never fail the suite).
function main() {
  try {
    ensureTuningDocs({ allowStale: true });
  } catch (err) {
    if (!(err instanceof DieError)) throw err;
    console.error(`doc-anchor coverage: fetch-tuning-docs: ${err.message}`);
    return 1;
  }
  const root = join(dirname(fileURLToPath(import.meta.url)), '..');
  const anchors = JSON.parse(readFileSync(join(root, 'packages/core/src/docs-content/chapters/nav-index.json'), 'utf8'));
  const { deadLinks, orphaned } = computeDocAnchorCoverage(DETECTORS, anchors);
  const driftCount = reportStampDrift(root, anchors);

  if (!deadLinks.length && !orphaned.length) {
    console.log('doc-anchor coverage: no dead links or orphaned Detector Catalog anchors.');
    return FAIL_ON_STAMP_DRIFT && driftCount ? 1 : 0;
  }

  console.error(
    `doc-anchor coverage: ${deadLinks.length} dead link(s), ${orphaned.length} orphaned Detector Catalog anchor(s)\n` +
      (deadLinks.length ? `  dead links (detector docAnchor not in nav-index.json): ${deadLinks.join(', ')}\n` : '') +
      (orphaned.length ? `  orphaned (nav-index.json Detector Catalog entry with no detector): ${orphaned.join(', ')}\n` : ''),
  );
  return 1;
}

if (isDirectExecution()) {
  process.exit(main());
}
