import { describe, it, expect, vi, afterEach } from 'vitest';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import {
  coreBuildId, coreSourceHash, EXPORT_SOURCE_HASH_FILE, exportSourceHash, resolveExportTemplate, resolveVendored, SOURCE_HASH_FILE,
} from '../src/load-vendored.js';

// A monorepo-shaped tree: <root>/core/src next to <root>/<pkg>/vendor-core.
/** @param {string | null | undefined} stamp */
function tree(stamp, { monorepo = true } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'sparkforensics-vendored-'));
  const srcDir = join(root, 'core', 'src');
  mkdirSync(srcDir, { recursive: true });
  writeFileSync(join(srcDir, 'analyzer.ts'), 'export const v = 2;\n');
  if (monorepo) writeFileSync(join(srcDir, 'load-vendored.js'), '');
  const pkgDir = join(root, 'pkg');
  mkdirSync(join(pkgDir, 'vendor-core'), { recursive: true });
  writeFileSync(join(pkgDir, 'vendor-core', 'analyzer.js'), 'export const v = 1;\n');
  if (stamp !== undefined) writeFileSync(join(pkgDir, 'vendor-core', SOURCE_HASH_FILE), `${stamp ?? coreSourceHash(srcDir)}\n`);
  return { root, srcDir, pkgDir };
}

describe('resolveVendored in a monorepo checkout', () => {
  /** @type {string[]} */
  const dirs = [];
  afterEach(() => {
    vi.restoreAllMocks();
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  });

  it('uses a vendor-core built from the current core/src, silently', () => {
    const { root, pkgDir } = tree(null);
    dirs.push(root);
    const stderr = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    expect(resolveVendored(pkgDir, 'analyzer')).toBe(join(pkgDir, 'vendor-core', 'analyzer.js'));
    expect(stderr).not.toHaveBeenCalled();
  });

  it('says so and loads core/src when vendor-core is stale or unstamped', () => {
    for (const stamp of ['0000', undefined]) {
      const { root, srcDir, pkgDir } = tree(stamp);
      dirs.push(root);
      const stderr = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
      expect(resolveVendored(pkgDir, 'analyzer')).toBe(join(srcDir, 'analyzer.ts'));
      expect(resolveVendored(pkgDir, 'analyzer')).toBe(join(srcDir, 'analyzer.ts'));
      expect(stderr).toHaveBeenCalledTimes(1);
      expect(String(stderr.mock.calls[0][0])).toMatch(/built from older packages\/core sources/);
      vi.restoreAllMocks();
    }
  });

  it('uses vendor-core, silently, when the sibling core/src belongs to an unrelated package', () => {
    const { root, pkgDir } = tree(undefined, { monorepo: false });
    dirs.push(root);
    const stderr = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    expect(resolveVendored(pkgDir, 'analyzer')).toBe(join(pkgDir, 'vendor-core', 'analyzer.js'));
    expect(stderr).not.toHaveBeenCalled();
  });
});

describe('coreBuildId: the build id an HTML export stamps', () => {
  /** @type {string[]} */
  const dirs = [];
  afterEach(() => {
    vi.restoreAllMocks();
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  });

  it('is the stamp of a vendor-core in use, and the hash of core/src otherwise', () => {
    vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    const current = tree(null);
    const stale = tree('0000');
    const published = tree('feedbeef', { monorepo: false });
    dirs.push(current.root, stale.root, published.root);

    expect(coreBuildId(current.pkgDir)).toBe(coreSourceHash(current.srcDir));
    expect(coreBuildId(stale.pkgDir)).toBe(coreSourceHash(stale.srcDir));
    expect(coreBuildId(published.pkgDir)).toBe('feedbeef');
  });

  it('is "dev" with neither a vendor-core nor a core/src beside the package', () => {
    const root = mkdtempSync(join(tmpdir(), 'sparkforensics-vendored-'));
    dirs.push(root);
    expect(coreBuildId(join(root, 'pkg'))).toBe('dev');
  });
});

// A checkout-shaped tree with the export build's sources. A template stamp is 'current' for the
// sources' hash, any other string as is, or absent when undefined; no key, no directory.
/** @param {{ vendored?: string, built?: string }} templates @param {{ monorepo?: boolean }} [opts] */
function exportTree(templates, { monorepo = true } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'sparkforensics-export-template-'));
  const pkgDir = join(root, 'packages', 'cli');
  const srcDir = join(root, 'packages', 'core', 'src');
  for (const dir of [pkgDir, srcDir, join(root, 'src'), join(root, 'public')]) mkdirSync(dir, { recursive: true });
  writeFileSync(join(srcDir, 'analyzer.ts'), 'export const v = 2;\n');
  if (monorepo) writeFileSync(join(srcDir, 'load-vendored.js'), '');
  writeFileSync(join(root, 'src', 'main.tsx'), 'export {};\n');
  writeFileSync(join(root, 'index.export.html'), '<!doctype html>');
  writeFileSync(join(root, 'vite.export.config.ts'), 'export default {};\n');
  const dirs = { vendored: join(pkgDir, 'export-template'), built: join(root, 'dist-export') };
  for (const [name, stamp] of Object.entries(templates)) {
    const dir = dirs[/** @type {'vendored' | 'built'} */ (name)];
    mkdirSync(dir);
    if (stamp !== undefined) {
      writeFileSync(join(dir, EXPORT_SOURCE_HASH_FILE), `${stamp === 'current' ? exportSourceHash(root) : stamp}\n`);
    }
  }
  return { root, pkgDir, ...dirs };
}

describe('resolveExportTemplate', () => {
  /** @type {string[]} */
  const roots = [];
  afterEach(() => {
    vi.restoreAllMocks();
    for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
  });

  /** @param {Parameters<typeof exportTree>} args */
  function resolveIn(...args) {
    const tree = exportTree(...args);
    roots.push(tree.root);
    const stderr = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    const resolved = resolveExportTemplate(tree.pkgDir);
    const warnings = stderr.mock.calls.map(([chunk]) => String(chunk)).join('');
    vi.restoreAllMocks();
    return { ...tree, resolved, warnings };
  }

  it('uses a current template silently, the packed one first', () => {
    const both = resolveIn({ vendored: 'current', built: 'current' });
    expect(both).toMatchObject({ resolved: both.vendored, warnings: '' });
    const builtOnly = resolveIn({ built: 'current' });
    expect(builtOnly).toMatchObject({ resolved: builtOnly.built, warnings: '' });
  });

  it('warns and uses a current dist-export when the packed template is stale or unstamped', () => {
    for (const vendored of ['0000', undefined]) {
      const tree = resolveIn({ vendored, built: 'current' });
      expect(tree.resolved).toBe(tree.built);
      expect(tree.warnings).toMatch(/built from older sources.*Using .*dist-export/);
    }
  });

  it('warns and keeps the template it has when none is current', () => {
    const packed = resolveIn({ vendored: '0000', built: '0000' });
    expect(packed.resolved).toBe(packed.vendored);
    expect(packed.warnings).toMatch(/built from older sources.*vendor-export-template/);
    const built = resolveIn({ built: undefined });
    expect(built.resolved).toBe(built.built);
    expect(built.warnings).toMatch(/built from older sources.*npm run build:export/);
  });

  it('is silent in an installed package, which has no sources to compare', () => {
    const tree = resolveIn({ vendored: '0000' }, { monorepo: false });
    expect(tree).toMatchObject({ resolved: tree.vendored, warnings: '' });
  });

  it('treats a change to any export source as stale', () => {
    const tree = exportTree({});
    roots.push(tree.root);
    for (const source of ['src/main.tsx', 'packages/core/src/analyzer.ts', 'index.export.html', 'vite.export.config.ts', 'public/favicon.svg']) {
      const before = exportSourceHash(tree.root);
      writeFileSync(join(tree.root, source), 'changed\n');
      expect(exportSourceHash(tree.root), source).not.toBe(before);
    }
  });
});
