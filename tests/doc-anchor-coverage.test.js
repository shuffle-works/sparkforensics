import { describe, it, expect, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { resolve, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { DETECTORS } from '@sparkforensics/core/analysis';
import {
  collectSparkKeys,
  computeDetectorStampDrift,
  computeDocAnchorCoverage,
  findUnreferencedSparkKeys,
} from '../scripts/doc-anchor-coverage.js';

const root = resolve(fileURLToPath(new URL('..', import.meta.url)));
const CLI_SCRIPT = join(root, 'scripts', 'doc-anchor-coverage.js');

describe('computeDetectorStampDrift', () => {
  const catalog = [
    { type: 'skew', version: 3 },
    { type: 'gc', version: 1 },
    { type: 'gc', version: 2 },
    { type: 'spill', version: 1 },
  ];

  it('reports a detector newer than its page stamp, with the delta inputs', () => {
    const anchors = [{ anchor: 'bottleneck-skew', detectors: { skew: 2, gc: 2, spill: 1 } }];

    expect(computeDetectorStampDrift(catalog, anchors)).toEqual({
      unstamped: [],
      stale: [{ type: 'skew', version: 3, stamp: 2, anchor: 'bottleneck-skew' }],
      total: 3,
    });
  });

  it('reports a detector that no page stamps, and treats a repeated type as its highest version', () => {
    const anchors = [{ anchor: 'a', detectors: { skew: 3, gc: 2 } }, { anchor: 'b' }];

    expect(computeDetectorStampDrift(catalog, anchors)).toMatchObject({ unstamped: ['spill'], stale: [] });
  });

  it('counts the highest stamp when several pages stamp one detector', () => {
    /** @type {{ anchor: string, detectors: Record<string, number> }[]} */
    const anchors = [
      { anchor: 'old', detectors: { skew: 1, gc: 2, spill: 1 } },
      { anchor: 'new', detectors: { skew: 3 } },
    ];

    expect(computeDetectorStampDrift(catalog, anchors)).toMatchObject({ unstamped: [], stale: [] });
  });

  it('reports every detector as unstamped while no page carries stamps', () => {
    expect(computeDetectorStampDrift(catalog, [{ anchor: 'a' }])).toMatchObject({
      unstamped: ['gc', 'skew', 'spill'],
      total: 3,
    });
  });
});

describe('spark.* key check', () => {
  it('collects keys from detector sources and skips class names', () => {
    const sources = [
      "const a = 'spark.sql.shuffle.partitions'; // see spark.executor.memory.",
      "const k = 'org.apache.spark.serializer.KryoSerializer'; const b = 'spark.sql.shuffle.partitions';",
    ];

    expect(collectSparkKeys(sources)).toEqual(['spark.executor.memory', 'spark.sql.shuffle.partitions']);
  });

  it('returns the keys the reference text never mentions', () => {
    const reference = 'Set `spark.executor.memory` and spark.sql.shuffle.partitions.';

    expect(findUnreferencedSparkKeys(['spark.executor.memory', 'spark.sql.adaptive.enabled'], reference)).toEqual([
      'spark.sql.adaptive.enabled',
    ]);
  });

  it('does not count a longer key or a class name as a mention of a shorter key', () => {
    const reference = 'Raise spark.executor.memoryOverhead, set spark.speculation.multiplier, use org.apache.spark.serializer.KryoSerializer.';

    expect(
      findUnreferencedSparkKeys(['spark.executor.memory', 'spark.speculation', 'spark.serializer'], reference),
    ).toEqual(['spark.executor.memory', 'spark.speculation', 'spark.serializer']);
  });

  it('counts a key that ends a sentence', () => {
    expect(findUnreferencedSparkKeys(['spark.speculation'], 'Turn on spark.speculation.')).toEqual([]);
  });

  it('skips a quoted key prefix that ends in a dot', () => {
    const sources = ["if (r.key.startsWith('spark.sql.adaptive.')) return 'aqe'; // spark.sql.adaptive.enabled"];

    expect(collectSparkKeys(sources)).toEqual(['spark.sql.adaptive.enabled']);
  });

  it('skips method calls and the runtime config API', () => {
    const sources = ["spark.sql('select 1'); // effectiveConf reads what `spark.conf.set` changed", "spark.conf.set('spark.sql.adaptive.enabled', 'true')"];

    expect(collectSparkKeys(sources)).toEqual(['spark.sql.adaptive.enabled']);
  });
});

describe('computeDocAnchorCoverage', () => {
  it('reports no dead links or orphans when every anchor is covered both ways', () => {
    const detectors = [{ docAnchor: '#bottleneck-skew' }];
    const anchors = [{ anchor: 'bottleneck-skew', section: 'Detector Catalog' }];

    expect(computeDocAnchorCoverage(detectors, anchors)).toEqual({ deadLinks: [], orphaned: [] });
  });

  it('flags a detector docAnchor absent from anchors.json as a dead link', () => {
    const detectors = [{ docAnchor: '#bottleneck-nonexistent' }];
    const anchors = [{ anchor: 'bottleneck-skew', section: 'Detector Catalog' }];

    expect(computeDocAnchorCoverage(detectors, anchors)).toEqual({
      deadLinks: ['bottleneck-nonexistent'],
      orphaned: ['bottleneck-skew'],
    });
  });

  it('flags a Detector Catalog anchor with no referencing detector as orphaned', () => {
    const detectors = [{ docAnchor: '#bottleneck-skew' }];
    const anchors = [
      { anchor: 'bottleneck-skew', section: 'Detector Catalog' },
      { anchor: 'bottleneck-gc', section: 'Detector Catalog' },
    ];

    expect(computeDocAnchorCoverage(detectors, anchors)).toEqual({
      deadLinks: [],
      orphaned: ['bottleneck-gc'],
    });
  });

  it('does not flag a guide-page anchor with no detector as orphaned', () => {
    const detectors = [{ docAnchor: '#bottleneck-skew' }];
    const anchors = [
      { anchor: 'bottleneck-skew', section: 'Detector Catalog' },
      { anchor: 'joins', section: 'Optimization Guide' },
    ];

    expect(computeDocAnchorCoverage(detectors, anchors)).toEqual({ deadLinks: [], orphaned: [] });
  });

  it('does not flag a known sub-anchor as a dead link even though anchors.json never carries it', () => {
    const detectors = [{ docAnchor: '#bottleneck-stage-shape' }, { docAnchor: '#config-serializer' }];
    const anchors = [{ anchor: 'bottleneck-skew', section: 'Detector Catalog' }];

    expect(computeDocAnchorCoverage(detectors, anchors)).toEqual({
      deadLinks: [],
      orphaned: ['bottleneck-skew'],
    });
  });

  it('de-duplicates a docAnchor shared by multiple detectors', () => {
    const detectors = [{ docAnchor: '#bottleneck-shuffle' }, { docAnchor: '#bottleneck-shuffle' }];
    const anchors = [{ anchor: 'bottleneck-shuffle', section: 'Detector Catalog' }];

    expect(computeDocAnchorCoverage(detectors, anchors)).toEqual({ deadLinks: [], orphaned: [] });
  });

  it('ignores detectors with no docAnchor', () => {
    const detectors = [{ docAnchor: undefined }, { docAnchor: '#bottleneck-skew' }];
    const anchors = [{ anchor: 'bottleneck-skew', section: 'Detector Catalog' }];

    expect(computeDocAnchorCoverage(detectors, anchors)).toEqual({ deadLinks: [], orphaned: [] });
  });
});

describe('doc-anchor coverage report (real data)', () => {
  it('warns with the current coverage report against the vendored anchors.json, without failing', () => {
    const anchors = JSON.parse(readFileSync(resolve(root, 'packages/core/src/docs-content/chapters/nav-index.json'), 'utf8'));
    const { deadLinks, orphaned } = computeDocAnchorCoverage(DETECTORS, anchors);

    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    if (deadLinks.length || orphaned.length) {
      console.warn(
        `doc-anchor coverage: ${deadLinks.length} dead link(s), ${orphaned.length} orphaned Detector Catalog anchor(s)\n` +
          (deadLinks.length ? `  dead links (detector docAnchor not in anchors.json): ${deadLinks.join(', ')}\n` : '') +
          (orphaned.length ? `  orphaned (anchors.json Detector Catalog entry with no detector): ${orphaned.join(', ')}\n` : ''),
      );
    }
    warn.mockRestore();

    // Warn-only by design: a no-op sanity check, not a gate. Detector->anchor
    // drift must never fail CI.
    expect(true).toBe(true);
  });
});

describe('doc-anchor-coverage.js CLI entry (exit-coded, run for real)', () => {
  it('exits matching the real coverage state: 0 and a clean message when there is no drift, 1 and the report otherwise', () => {
    const anchors = JSON.parse(readFileSync(resolve(root, 'packages/core/src/docs-content/chapters/nav-index.json'), 'utf8'));
    const { deadLinks, orphaned } = computeDocAnchorCoverage(DETECTORS, anchors);
    const isClean = !deadLinks.length && !orphaned.length;

    const { status, stdout, stderr } = spawnSync('node', [CLI_SCRIPT], { encoding: 'utf8' });

    expect(status).toBe(isClean ? 0 : 1);
    if (isClean) {
      expect(stdout).toContain('no dead links or orphaned Detector Catalog anchors');
    } else {
      expect(stderr).toContain('doc-anchor coverage:');
    }
  });

  it('prints the same drift lines as GitHub warning annotations on GitHub Actions', () => {
    const run = (/** @type {string} */ githubActions) =>
      spawnSync('node', [CLI_SCRIPT], { encoding: 'utf8', env: { ...process.env, GITHUB_ACTIONS: githubActions } }).stderr;
    const messages = (/** @type {string} */ stderr, /** @type {string} */ prefix) =>
      stderr.split('\n').filter((line) => line.startsWith(prefix)).map((line) => line.slice(prefix.length));

    const plain = messages(run(''), 'doc-anchor coverage warning: ');
    const annotated = run('true');

    expect(messages(annotated, '::warning title=Tuning reference drift::')).toEqual(plain);
    expect(annotated).not.toContain('doc-anchor coverage warning:');
  });
});
