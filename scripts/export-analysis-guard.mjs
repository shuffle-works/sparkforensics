// Build-time guard for the HTML export bundle (vite.export.config.ts): the
// exported dashboard renders the conclusions its payload carries, so its module
// graph may reach only an allowlist of core modules, and none of the live app's
// ingest or export modules. Fails the build naming each offending module, why,
// and one importer chain back to the entry.
import path from 'node:path';

/** The core modules the export entry may reach (`export` and `view-model` are pure re-export entry
 * points over modules on this list): presentation helpers, the payload contract and
 * decoder, finding identity keys, the plan views, the Findings board rollup it recomputes under a
 * filter, and the Scaling Simulator's viewer-driven what-if. Any other packages/core module fails the build, so a
 * new analysis import forces a decision: move its result into interpretRun, or add it here as
 * something that only responds to what the viewer does. */
export const ALLOWED_EXPORT_CORE_MODULES = [
  ...[
    'config-patch-format', 'core-count', 'docs-config', 'docs-site-config', 'evidence-availability', 'export', 'export-data',
    'finding-action-label', 'finding-filter-predicate', 'finding-generic-recommendation', 'finding-identity',
    'finding-names', 'finding-presentation', 'finding-tag-help', 'findings-of-type',
    'impact-band-order', 'intervals', 'plan-dot', 'plan-duration-attribution', 'plan-graph-model', 'plan-node-detail',
    'plan-summary', 'plan-tree-walk',
    'recommendation-rollup', 'run-payload', 'run-serialization', 'run-timing', 'scaling-sim', 'sql-stages', 'task-failure',
    'text-format', 'units', 'view-model',
  ].map((name) => `packages/core/src/${name}.ts`),
  // Each detector folder's presentation half, its shared helpers and the index that lists them.
  ...['presentation-shared', 'presentations'].map((name) => `packages/core/src/detectors/${name}.ts`),
  ...[
    'autoscaling-churn', 'broadcast-sizing', 'cache-utilization', 'caching-opportunity',
    'cold-start', 'config-audit', 'core-locality', 'duplicate-plan-subtree', 'failures', 'gc', 'graviton-candidate',
    'incomplete-run', 'job-failure-rate', 'join-key-cast', 'memory-utilization', 'merge-rewrite',
    'nested-loop-join', 'partition-sizing', 'python-udf', 'retry-waste', 'right-sizing', 'shuffle',
    'skew', 'slow-host', 'small-files', 'speculation-waste', 'spill', 'stage-failed', 'stage-shape',
    'stage-slowness', 'straggler', 'tiny-task', 'unpruned-scan', 'unsupported-runtime', 'utilization',
  ].map((folder) => `packages/core/src/detectors/${folder}/presentation.ts`),
  'packages/core/src/vendor/fflate.js',
];

/** Live app modules the export build swaps for stubs (vite.export.config.ts) or never imports. */
export const LIVE_ONLY_MODULES = [
  'src/store/useIngest.ts',
  'src/view/useRecentFiles.ts',
  'src/view/useLogIntake.ts',
  'src/view/EvidenceExport.tsx',
  'src/view/core-usage-histogram-data.ts',
];

const CORE_PREFIX = 'packages/core/';

/**
 * Why `module` may not be in the export graph, or null when it may.
 * @param {string} module
 */
export function exportModuleViolation(module) {
  if (LIVE_ONLY_MODULES.includes(module)) return 'live-only module';
  if (module.startsWith(CORE_PREFIX) && !ALLOWED_EXPORT_CORE_MODULES.includes(module)) {
    return 'core module not on the export allowlist';
  }
  return null;
}

/**
 * @param {string} root
 * @param {string} id
 */
function toRepoPath(root, id) {
  return path.relative(root, id.split('?')[0]).split(path.sep).join('/');
}

/**
 * Every module in a build's graph the export may not reach, each with why and the shortest
 * importer chain from an entry (a module nothing imports) down to it.
 * `importersOf(id)` returns the ids that import `id`, statically or dynamically.
 * @param {Iterable<string>} moduleIds
 * @param {(id: string) => string[]} importersOf
 * @param {string} root
 */
export function findForbiddenModules(moduleIds, importersOf, root) {
  /** @type {{ module: string, reason: string, chain: string[] }[]} */
  const violations = [];
  for (const id of moduleIds) {
    const module = toRepoPath(root, id);
    const reason = exportModuleViolation(module);
    if (reason == null) continue;
    /** @type {Map<string, string | null>} */
    const parent = new Map([[id, null]]);
    const queue = [id];
    let top = id;
    while (queue.length > 0) {
      const current = /** @type {string} */ (queue.shift());
      const importers = importersOf(current);
      if (importers.length === 0) { top = current; break; }
      for (const importer of importers) {
        if (parent.has(importer)) continue;
        parent.set(importer, current);
        queue.push(importer);
      }
    }
    /** @type {string[]} */
    const chain = [];
    for (let at = /** @type {string | null | undefined} */ (top); at != null; at = parent.get(at)) chain.push(toRepoPath(root, at));
    violations.push({ module, reason, chain });
  }
  return violations;
}

/** @param {{ module: string, reason: string, chain: string[] }[]} violations */
export function formatViolations(violations) {
  return [
    'The export bundle reaches modules it may not (see scripts/export-analysis-guard.mjs):',
    ...violations.map(({ module, reason, chain }) => `  ${module} (${reason})\n    via ${chain.join(' -> ')}`),
  ].join('\n');
}

/**
 * Vite plugin: errors at the end of the build when the graph reaches a module it may not.
 * @param {string} root
 * @returns {import('vite').Plugin}
 */
export function exportAnalysisGuard(root) {
  return {
    name: 'export-analysis-guard',
    apply: 'build',
    buildEnd(error) {
      if (error) return;
      /** @param {string} id */
      const importersOf = (id) => {
        const info = this.getModuleInfo(id);
        return [...(info?.importers ?? []), ...(info?.dynamicImporters ?? [])];
      };
      const violations = findForbiddenModules([...this.getModuleIds()], importersOf, root);
      if (violations.length > 0) this.error(formatViolations(violations));
    },
  };
}
