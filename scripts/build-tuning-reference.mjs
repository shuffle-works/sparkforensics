// Offline render step: turns the generated, gitignored tuning-reference
// markdown (written by scripts/fetch-tuning-docs.mjs from the pin in
// upstream.json, which docs:dev/docs:build run first) into
// VitePress pages under docs-site/, one per manifest entry. Only reshapes
// markdown (inject manifest anchor onto each h1, rewrite same-page cross-refs
// into sibling-page links); VitePress renders HTML.
import { cpSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { pageForAnchor, isKnownDocAnchor } from '../packages/core/src/docs-config.ts';
import { renderThresholdTable } from '../packages/core/src/threshold-table.ts';

/** @typedef {{ anchor: string, title: string, brief?: string }} PageEntry */
/** @typedef {PageEntry & { store: string, slug: string }} NavEntry */

const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const DOCS_CONTENT = join(REPO_ROOT, 'packages', 'core', 'src', 'docs-content');
const OUT_SPARK = join(REPO_ROOT, 'docs-site', 'tuning-reference');
const DIAGRAMS_SRC = join(DOCS_CONTENT, 'diagrams');
// Alongside the generated pages (not docs-site/public/): VitePress resolves
// markdown img/srcset paths as real Vite asset imports relative to the page on
// disk, so diagrams must be real files reachable by a plain relative path.
const OUT_DIAGRAMS = join(OUT_SPARK, 'diagrams');

/**
 * @param {string} md
 * @param {string} anchor
 */
export function injectHeadingAnchor(md, anchor) {
  const lines = md.split('\n');
  const i = lines.findIndex((l) => /^# \S/.test(l));
  if (i === -1 || /\{#[a-z0-9-]+\}\s*$/.test(lines[i])) return md;
  lines[i] = `${lines[i].replace(/\s*$/, '')} {#${anchor}}`;
  return lines.join('\n');
}

// isKnown takes a '#'-prefixed anchor (matches isKnownDocAnchor); resolvePage
// takes the bare anchor (matches pageForAnchor).
/**
 * @param {string} md
 * @param {string} pageAnchor
 * @param {(anchor: string) => boolean} isKnown
 * @param {(anchor: string) => string} resolvePage
 */
export function rewriteCrossLinks(md, pageAnchor, isKnown, resolvePage) {
  return md.replace(/\]\(#([a-z0-9-]+)\)/g, (whole, target) => {
    if (!isKnown(`#${target}`)) return whole;
    const owner = resolvePage(target);
    if (owner === pageAnchor) return whole;
    return owner === target ? `](./${owner})` : `](./${owner}#${target})`;
  });
}

// Each `<!-- detector:<type> -->` marker line becomes the thresholds table built from that
// detector's definition; a detector without thresholds leaves nothing. An unknown type throws.
/** @param {string} md */
export function injectThresholdTables(md) {
  return md.replace(/^<!-- detector:([A-Za-z]+) -->\n?/gm, (_, type) => {
    const table = renderThresholdTable(type);
    return table ? `${table}\n` : '';
  });
}

// Reference pages are their own product inside this docs site, so they name
// it in the tab title and carry their own meta description instead of the
// site-wide SparkForensics defaults from config.ts. The hand-authored landing
// page (docs-site/tuning-reference/index.md) uses REFERENCE_DESCRIPTION too.
export const TITLE_TEMPLATE = ':title | Spark Tuning Reference';
export const REFERENCE_DESCRIPTION =
  'Spark Tuning Reference: move from a job symptom to the Spark mechanics and settings that can change its outcome.';

// JSON.stringify yields a valid YAML double-quoted scalar for any string.
/** @param {PageEntry} entry */
export function pageFrontmatter(entry) {
  if (!entry.brief?.trim()) {
    throw new Error(`Tuning reference entry "${entry.anchor}" has no brief in content/manifest.yaml; every page needs one for its meta description.`);
  }
  return [
    '---',
    `title: ${JSON.stringify(entry.title)}`,
    `titleTemplate: ${JSON.stringify(TITLE_TEMPLATE)}`,
    `description: ${JSON.stringify(entry.brief)}`,
    '---',
    '',
    '',
  ].join('\n');
}

// Turns one entry's generated markdown into the full VitePress page source.
/**
 * @param {PageEntry} entry
 * @param {string} md
 * @param {(anchor: string) => boolean} isKnown
 * @param {(anchor: string) => string} resolvePage
 */
export function renderPage(entry, md, isKnown, resolvePage) {
  let body = injectHeadingAnchor(md, entry.anchor);
  body = rewriteCrossLinks(body, entry.anchor, isKnown, resolvePage);
  body = rewriteDiagramPaths(body);
  body = injectThresholdTables(body);
  return pageFrontmatter(entry) + body;
}

/** @param {NavEntry} entry */
function sourceFileFor(entry) {
  return join(DOCS_CONTENT, entry.store, `${entry.slug}.md`);
}

// Chapters reference 'diagrams/x.svg', bottlenecks '../diagrams/x.svg'; all
// pages land flat in OUT_SPARK, so normalize both to './diagrams/x.svg'. The
// leading './' is required: Vue's asset-url transform treats a bare
// 'diagrams/...' as a module specifier, and Rollup then fails to resolve it.
/** @param {string} md */
export function rewriteDiagramPaths(md) {
  return md.replace(/(?:\.\.\/)?diagrams\//g, './diagrams/');
}

// Copies the generated diagram SVGs next to the generated pages so each './diagrams/
// x.svg' resolves to a real file for Vite.
function copyDiagrams() {
  rmSync(OUT_DIAGRAMS, { recursive: true, force: true });
  if (!existsSync(DIAGRAMS_SRC)) return;
  mkdirSync(OUT_DIAGRAMS, { recursive: true });
  cpSync(DIAGRAMS_SRC, OUT_DIAGRAMS, { recursive: true });
}

// Deletes every generated page but preserves the hand-authored index.md (no
// manifest anchor is "index", so *.md except index.md is safe to remove).
// Clearing all of them (not just the current anchor set) also drops stale pages
// left behind when an upstream anchor is renamed or removed.
/** @param {string} outDir */
function cleanGenerated(outDir) {
  if (!existsSync(outDir)) { mkdirSync(outDir, { recursive: true }); return; }
  for (const f of readdirSync(outDir)) {
    if (f === 'index.md') continue;
    if (f.endsWith('.md')) rmSync(join(outDir, f));
  }
}

// isKnown/resolvePage drive rewriteCrossLinks; the docs-config pair also
// resolves metric/config/stage sub-anchors that aren't their own nav entries.
/**
 * @param {string} navIndexPath
 * @param {string} outDir
 * @param {(anchor: string) => boolean} isKnown
 * @param {(anchor: string) => string} resolvePage
 */
function renderCorpus(navIndexPath, outDir, isKnown, resolvePage) {
  const nav = JSON.parse(readFileSync(navIndexPath, 'utf8'));
  cleanGenerated(outDir);
  for (const entry of nav) {
    const md = readFileSync(sourceFileFor(entry), 'utf8');
    writeFileSync(join(outDir, `${entry.anchor}.md`), renderPage(entry, md, isKnown, resolvePage));
  }
}

function main() {
  copyDiagrams();
  renderCorpus(join(DOCS_CONTENT, 'chapters', 'nav-index.json'), OUT_SPARK, isKnownDocAnchor, pageForAnchor);
  console.log('build-tuning-reference: generated tuning-reference/ pages.');
}

if (process.argv[1] && join(process.argv[1]) === fileURLToPath(import.meta.url)) main();
