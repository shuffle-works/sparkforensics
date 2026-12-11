import { describe, it, expect } from 'vitest';
import { readFileSync, readdirSync } from 'node:fs';
import { resolve } from 'node:path';
import { renderThresholdTable, injectThresholdTables, THRESHOLD_LABELS } from '../packages/core/src/threshold-table.ts';
import { DETECTORS } from '../packages/core/src/detector-catalog.ts';
import { TYPE_TAG_MAP } from '../packages/core/src/finding-presentation.ts';
import { pageForAnchor } from '../packages/core/src/docs-config.ts';

const docsContent = resolve(import.meta.dirname, '../packages/core/src/docs-content');
const MARKER = /<!-- detector:([A-Za-z]+) -->/g;

describe('renderThresholdTable', () => {
  it('renders each threshold of a detector with a label and unit', () => {
    expect(renderThresholdTable('failures')).toBe([
      '| Threshold | Value |', '| --- | --- |',
      '| Minimum tasks | 10 |', '| Warning failed-task share | 5% |', '| Critical failed-task share | 20% |',
    ].join('\n'));
  });

  it('formats byte values and tier lists', () => {
    expect(renderThresholdTable('broadcastSizing')).toContain('| Broadcast size tiers | 10 MiB, 100 MiB, 1 GiB |');
  });

  it('renders nothing for a detector without thresholds', () => {
    expect(renderThresholdTable('incompleteRun')).toBe('');
  });

  it('rejects an unknown detector type', () => {
    expect(() => renderThresholdTable('noSuchDetector')).toThrow(/Unknown detector type "noSuchDetector"/);
  });

  it('labels every threshold of every detector, and no stale one', () => {
    for (const d of DETECTORS) {
      const names = Object.keys(d.thresholds);
      for (const name of names) expect(THRESHOLD_LABELS[d.type]?.[name], `${d.type}.${name}`).toBeDefined();
    }
    for (const [type, labels] of Object.entries(THRESHOLD_LABELS)) {
      const names = new Set(DETECTORS.filter((d) => d.type === type).flatMap((d) => Object.keys(d.thresholds)));
      for (const name of Object.keys(labels)) expect(names.has(name), `stale label ${type}.${name}`).toBe(true);
    }
  });
});

describe('injectThresholdTables', () => {
  it('replaces a marker line with the table and drops a marker with no thresholds', () => {
    const out = injectThresholdTables('a\n\n<!-- detector:coldStart -->\n\nb\n<!-- detector:incompleteRun -->\nc');
    expect(out).toContain('| Wait for the first executor | 30 s |');
    expect(out).not.toContain('<!--');
    expect(out).toContain('b\nc');
  });

  it('fails on an unknown type', () => {
    expect(() => injectThresholdTables('<!-- detector:nope -->\n')).toThrow(/nope/);
  });
});

describe('vendored reference pages', () => {
  const pages = ['tuning', 'chapters'].flatMap((dir) => readdirSync(resolve(docsContent, dir))
    .filter((f) => f.endsWith('.md')).map((f) => ({ file: `${dir}/${f}`, md: readFileSync(resolve(docsContent, dir, f), 'utf8') })));

  it('names a known detector type at every marker', () => {
    /** @type {Set<string>} */
    const known = new Set(DETECTORS.map((d) => d.type));
    const markers = pages.flatMap(({ file, md }) => [...md.matchAll(MARKER)].map((m) => ({ file, type: m[1] })));
    expect(markers.length).toBeGreaterThan(0);
    for (const { file, type } of markers) expect(known.has(type), `${file}: ${type}`).toBe(true);
  });

  it('carries the tags sparkforensics renders for the detectors it documents', () => {
    const tagsByPage = new Map(pages.map(({ file, md }) => [file.replace(/^.*\//, '').replace(/\.md$/, ''), [...md.matchAll(/<span class="tag">([^<]+)<\/span>/g)].map((m) => m[1])]));
    /** @type {{ anchor: string, slug: string }[]} */
    const nav = JSON.parse(readFileSync(resolve(docsContent, 'chapters/nav-index.json'), 'utf8'));
    const knownTags = new Set(Object.values(TYPE_TAG_MAP));
    let checked = 0;
    for (const d of DETECTORS) {
      if (!d.docAnchor?.startsWith('#bottleneck-')) continue;
      const entry = nav.find((e) => e.anchor === pageForAnchor(String(d.docAnchor).slice(1)));
      expect(entry, `${d.type}: no reference page for ${d.docAnchor}`).toBeDefined();
      const tags = tagsByPage.get(String(entry?.slug)) ?? [];
      expect(tags.length, `${entry?.slug} carries no tags`).toBeGreaterThan(0);
      for (const tag of tags) {
        if (tag !== 'EXPERIMENTAL') expect(knownTags.has(tag), `${entry?.slug} carries unknown tag ${tag}`).toBe(true);
      }
      for (const type of d.emits) {
        const tag = /** @type {Record<string, string>} */ (TYPE_TAG_MAP)[type];
        expect(tag, `${type} has no tag`).toBeDefined();
        expect(tags, `${entry?.slug} should carry ${tag} for ${type}`).toContain(tag);
        checked++;
      }
    }
    expect(checked).toBeGreaterThan(0);
  });
});
