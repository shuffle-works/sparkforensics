import { describe, it, expect } from 'vitest';
import { fileURLToPath } from 'node:url';
import { analyzedRunFrom } from './fixtures/analyzed-run.js';
import { effectiveSparkConf, overlayModifiedConfigs } from '../src/spark-conf.ts';
import { diagnoseJoinSkew, isSkewJoinNode } from '../src/aqe-skew.ts';
import { makeTypedStage, makeApp, dataTail } from './fixtures/stage-app-fixtures.js';
import { present, firstOfType } from './fixtures/present.js';

const MiB = 1024 * 1024;

/** @param {Finding} f @returns {f is import('../src/finding-types.ts').PartitionSizingFinding} */
const isShuffleSkew = (f) => f.type === 'partitionSizing' && f.rule === 'shufflePartitionSkew';

/** The property a conf remediation names; a code remediation names none. */
const remedyKey = (/** @type {Remediation} */ r) => (r.kind === 'conf' ? r.key : undefined);
const KEY_REMEDY = 'salt the key or repartition on a better key';

/** @typedef {import('../src/types.ts').PlanNode} PlanNode */
/** @typedef {import('../src/types.ts').Finding} Finding */
/** @typedef {import('../src/finding-types.ts').Remediation} Remediation */

/**
 * @param {string} name
 * @param {PlanNode[]} [children]
 * @param {{ detail?: string, metrics?: NonNullable<PlanNode['metrics']>, stageIds?: number[] | null }} [extra]
 * @returns {PlanNode}
 */
const node = (name, children = [], extra = {}) => ({ name, detail: extra.detail ?? name, metrics: extra.metrics ?? [], children, ...(extra.stageIds ? { stageIds: extra.stageIds } : {}) });
// `bytes` is what the side's exchange wrote: the plan metric that says how much each join input shuffled.
/**
 * @param {string} [origin]
 * @param {number | null} [bytes]
 * @param {number[] | null} [stageIds]
 */
const exchange = (origin = 'ENSURE_REQUIREMENTS', bytes = null, stageIds = null) => node('Exchange', [node('Exchange', [], { detail: '' })], {
  detail: `Exchange hashpartitioning(k#1L, 16), ${origin}, [plan_id=9]`,
  metrics: bytes == null ? [] : [{ name: 'shuffle bytes written', value: bytes }],
  ...(stageIds ? { stageIds } : {}),
});
/**
 * @param {string} [origin]
 * @param {number | null} [bytes]
 * @param {number[] | null} [stageIds]
 */
const shuffleStage = (origin, bytes, stageIds) => node('ShuffleQueryStage', [exchange(origin, bytes, stageIds)], { detail: 'ShuffleQueryStage 0' });
/**
 * @param {string} detail
 * @param {NonNullable<PlanNode['metrics']>} [metrics]
 * @returns {(child: PlanNode) => PlanNode}
 */
const read = (detail, metrics = []) => (child) => node('AQEShuffleRead', [child], { detail: `AQEShuffleRead ${detail}`.trim(), metrics });
/** @param {PlanNode} child */
const codegen = (child) => node('WholeStageCodegen (3)', [node('Sort', [node('InputAdapter', [child])], { detail: 'Sort [k#1L ASC NULLS FIRST], false, 0' })]);
/**
 * @param {string} [origin]
 * @param {((child: PlanNode) => PlanNode) | null} [aqeRead]
 * @param {number | null} [bytes]
 * @param {number[] | null} [stageIds]
 */
const side = (origin, aqeRead, bytes, stageIds) => codegen(aqeRead ? aqeRead(shuffleStage(origin, bytes, stageIds)) : shuffleStage(origin, bytes, stageIds));
/**
 * @param {string} type
 * @param {PlanNode} left
 * @param {PlanNode} right
 * @param {{ name?: string, stageIds?: number[] | null }} [options]
 */
const join = (type, left, right, { name = 'SortMergeJoin', stageIds = [4] } = {}) => node(
  name, [node('InputAdapter', [left]), node('InputAdapter', [right])], { detail: `${name} [k#1L], [k#4L], ${type}`, stageIds });
/** @param {PlanNode} root */
const finalPlan = (root) => node('AdaptiveSparkPlan', [node('WholeStageCodegen (5)', [root], { stageIds: [4] })], { detail: 'AdaptiveSparkPlan isFinalPlan=true' });

/**
 * @param {Record<string, string>} [config]
 * @param {string} [sparkVersion]
 */
const confOf = (config = {}, sparkVersion = '3.5.9') => (/** @type {string} */ key) => effectiveSparkConf({ sparkVersion, properties: config }, key)?.value;
/**
 * @param {PlanNode | null} plan
 * @param {{ readMax?: number, readP50?: number, config?: Record<string, string>, stageId?: number, sparkVersion?: string,
 *   stageShuffleReadBytes?: number, tailData?: { ratio: number | null } }} [options]
 */
const diagnose = (plan, { readMax = 120 * MiB, readP50 = 2 * MiB, config = {}, stageId = 4, sparkVersion = '3.5.9', stageShuffleReadBytes, tailData } = {}) => diagnoseJoinSkew({
  plan, stageId, readMax, readP50, stageShuffleReadBytes, ...(tailData ? { tailData } : {}), conf: confOf(config, sparkVersion), sparkVersion, keyRemedy: KEY_REMEDY,
});
/** The diagnosis of a plan the test expects to be diagnosable. */
const diagnosed = (/** @type {Parameters<typeof diagnose>} */ ...args) => {
  const diagnosis = diagnose(...args);
  if (!diagnosis) throw new Error('expected a join skew diagnosis');
  return diagnosis;
};
const plain = () => side('ENSURE_REQUIREMENTS');
// A join whose right input shuffled next to nothing, so the task's read is the left side's alone.
const leftOnly = (/** @type {string} */ type = 'Inner') => finalPlan(join(type, side('ENSURE_REQUIREMENTS', null, 400 * MiB), side('ENSURE_REQUIREMENTS', null, 1 * MiB)));
// A join whose two inputs shuffled alike: a task's read sums two partitions of similar size.
const balanced = (/** @type {string} */ type = 'Inner') => finalPlan(join(type, side('ENSURE_REQUIREMENTS', null, 400 * MiB), side('ENSURE_REQUIREMENTS', null, 400 * MiB)));

describe('diagnoseJoinSkew on hand-built final plans', () => {
  it('reports a split from the join name and the skewed read, with the counts', () => {
    const skewedRead = read('skewed', [{ name: 'number of skewed partitions', value: 1 }, { name: 'number of skewed partition splits', value: 4 }]);
    const plan = finalPlan(join('Inner', side('ENSURE_REQUIREMENTS', skewedRead), side('ENSURE_REQUIREMENTS', read('')), { name: 'SortMergeJoin(skew=true)' }));
    const d = diagnosed(plan, { readMax: 31 * MiB });
    expect(d.case).toBe('split');
    expect(d.text).toMatch(/already split 1 skewed partition into 4 tasks.*not join skew/);
    expect(d.remediation).toEqual([]);
  });

  it('reads a shuffled-hash join the same way (no Sort over the shuffle)', () => {
    const bare = (/** @type {(child: PlanNode) => PlanNode} */ read_) => node('InputAdapter', [read_(shuffleStage('ENSURE_REQUIREMENTS'))]);
    const plan = finalPlan(node('ShuffledHashJoin(skew=true)', [bare(read('skewed')), bare(read(''))], { detail: 'ShuffledHashJoin(skew=true) [k#1L], [k#4L], Inner, BuildRight', stageIds: [4] }));
    expect(diagnosed(plan).case).toBe('split');
    const unsplit = finalPlan(node('ShuffledHashJoin', [bare((c) => c), bare((c) => c)], { detail: 'ShuffledHashJoin [k#1L], [k#4L], Inner, BuildRight', stageIds: [4] }));
    expect(diagnosed(unsplit, { config: { 'spark.sql.adaptive.skewJoin.skewedPartitionThresholdInBytes': '4MB' } }).case).toBe('notSplit');
  });

  it('is below the threshold when the largest partition is under the effective one', () => {
    const plan = finalPlan(join('Inner', plain(), plain()));
    const d = diagnosed(plan);
    expect(d.case).toBe('belowThreshold');
    expect(d.text).toMatch(/126 MB.*under the 256MB.*skewedPartitionThresholdInBytes/);
    expect(d.remediation).toEqual([{ kind: 'conf', surface: 'config', key: 'spark.sql.adaptive.skewJoin.skewedPartitionThresholdInBytes', direction: 'decrease', suggested: null }]);
  });

  it('names both when the partition is under the threshold and not far enough over the median', () => {
    const d = diagnosed(leftOnly(), { readMax: 64 * MiB, readP50: 20 * MiB });
    expect(d.case).toBe('belowThreshold');
    expect(d.text).toMatch(/under the 256MB threshold.*and only 3\.2× the median, under the 5× factor.*lower both/);
    expect(d.remediation.map(remedyKey)).toEqual(['spark.sql.adaptive.skewJoin.skewedPartitionThresholdInBytes', 'spark.sql.adaptive.skewJoin.skewedPartitionFactor']);
  });

  it('uses the per-query threshold, and blames the factor when only the factor is not met', () => {
    const low = { 'spark.sql.adaptive.skewJoin.skewedPartitionThresholdInBytes': '4MB' };
    // Over the 4 MiB threshold but under 5x the 30 MiB median.
    const d = diagnosed(leftOnly(), { readMax: 100 * MiB, readP50: 30 * MiB, config: low });
    expect(d.case).toBe('belowThreshold');
    expect(d.text).toMatch(/only 3\.33× the median.*5×.*skewedPartitionFactor/);
    expect(remedyKey(d.remediation[0])).toBe('spark.sql.adaptive.skewJoin.skewedPartitionFactor');
  });

  it('says the tail is not partition-size skew when the reads are even, with no threshold or factor advice', () => {
    for (const [readMax, readP50] of [[11 * MiB, 10 * MiB], [300 * MiB, 250 * MiB]]) {
      const d = diagnosed(leftOnly(), { readMax, readP50 });
      expect(d.case).toBe('evenReads');
      expect(d.text).toMatch(/shuffle reads are even.*not partition-size skew/);
      expect(d.text).not.toMatch(/threshold|factor/);
      expect(d.remediation).toEqual([]);
    }
    expect(diagnosed(leftOnly(), { readMax: 11 * MiB, readP50: 10 * MiB }).text).toContain('1.1× the median');
  });

  it('judges each side against its own median, so summed reads alone prove neither even reads nor a factor', () => {
    // Left: median 1 MiB with one 400 MiB partition. Right: 100 MiB everywhere. A task reads 101 MiB
    // at the median and 500 MiB at the maximum: 4.95x summed, but the left partition is 400x its side's median.
    const sums = { readMax: 500 * MiB, readP50: 101 * MiB };
    const d = diagnosed(balanced(), sums);
    expect(d.case).toBe('notSplit');
    expect(d.text).not.toMatch(/only 4\.95×|factor/);
    // Right side everywhere ~1 GiB, left one 400 MiB partition: the sums look even, the left side may not be.
    expect(diagnosed(balanced(), { readMax: 1.4 * 1024 * MiB, readP50: 1.02 * 1024 * MiB }).case).toBe('notSplit');
    // The same sums with the right side shuffling next to nothing are one side's reads, and are judged.
    expect(diagnosed(leftOnly(), sums).case).toBe('belowThreshold');
    // A plan with no shuffle sizes cannot isolate a side either.
    expect(diagnosed(finalPlan(join('Inner', plain(), plain())), { readMax: 11 * MiB, readP50: 10 * MiB }).case).toBe('belowThreshold');
  });

  it('still proves a partition is under the threshold from the summed read, an upper bound on any one partition', () => {
    const d = diagnosed(balanced(), { readMax: 100 * MiB, readP50: 20 * MiB });
    expect(d.case).toBe('belowThreshold');
    expect(d.text).toMatch(/under the 256MB AQE needs/);
  });

  it('prints the skew factor ratio with two decimals', () => {
    const low = { 'spark.sql.adaptive.skewJoin.skewedPartitionThresholdInBytes': '4MB' };
    const d = diagnosed(leftOnly(), { readMax: 99 * MiB, readP50: 20 * MiB, config: low });
    expect(d.text).toContain('only 4.95× the median, under the 5×');
  });

  it('does not call a tail that data volume explains even reads, nor a cured one', () => {
    const tailData = { ratio: 9 };
    const even = diagnosed(leftOnly(), { readMax: 11 * MiB, readP50: 10 * MiB, tailData });
    expect(even.case).not.toBe('evenReads');
    expect(even.text).not.toMatch(/reads are even|not partition-size skew/);
    const skewedRead = read('skewed', [{ name: 'number of skewed partitions', value: 1 }, { name: 'number of skewed partition splits', value: 4 }]);
    const split = finalPlan(join('Inner', side('ENSURE_REQUIREMENTS', skewedRead), side('ENSURE_REQUIREMENTS', read('')), { name: 'SortMergeJoin(skew=true)' }));
    const d = diagnosed(split, { readMax: 31 * MiB, tailData });
    expect(d.case).toBe('split');
    expect(d.text).toMatch(/already split 1 skewed partition into 4 tasks, yet the slow tasks still read far more data.*a median 9× the data/);
    expect(d.text).not.toMatch(/GC pause|not join skew/);
    expect(d.remediation).toEqual([{ kind: 'code', surface: 'code', hint: KEY_REMEDY }]);
  });

  it('cannot tell when a coalesced read may be many small partitions', () => {
    const coalesced = side('ENSURE_REQUIREMENTS', read('coalesced'));
    const plan = finalPlan(join('Inner', coalesced, coalesced));
    // 2 MiB advisory size: a 3 MiB task is two partitions at most 1 MiB each.
    const cfg = { 'spark.sql.adaptive.skewJoin.skewedPartitionThresholdInBytes': '1MB', 'spark.sql.adaptive.advisoryPartitionSizeInBytes': '2MB' };
    expect(diagnose(plan, { readMax: 3 * MiB, readP50: 3 * MiB, config: cfg })).toBeNull();
    expect(diagnosed(plan, { readMax: 40 * MiB, readP50: 3 * MiB, config: cfg }).case).not.toBe('belowThreshold');
  });

  const low = { 'spark.sql.adaptive.skewJoin.skewedPartitionThresholdInBytes': '4MB' };

  it('blames an aggregate or a window between the join and its shuffle', () => {
    const above = (/** @type {string} */ name) => node('InputAdapter', [node(name, [node('WholeStageCodegen (3)', [node('Sort', [node('InputAdapter', [shuffleStage('ENSURE_REQUIREMENTS')])])])])]);
    const window = diagnosed(finalPlan(node('SortMergeJoin', [above('Window'), node('InputAdapter', [plain()])], { detail: 'SortMergeJoin [k#1L], [k#4L], Inner', stageIds: [4] })), { config: low });
    expect(window.case).toBe('planShape');
    expect(window.text).toMatch(/left input comes from a window instead of a shuffle/);
    expect(window.remediation).toEqual([{ kind: 'code', surface: 'code', hint: KEY_REMEDY }]);
    const aggregate = diagnosed(finalPlan(node('SortMergeJoin', [node('InputAdapter', [plain()]), above('HashAggregate')], { detail: 'SortMergeJoin [k#1L], [k#4L], Inner', stageIds: [4] })), { config: low });
    expect(aggregate.text).toMatch(/right input comes from an aggregate/);
  });

  it('keeps an aggregate below the exchange out of the way', () => {
    const exchangeOverAggregate = node('ShuffleQueryStage', [node('Exchange', [node('SortAggregate', [], { detail: 'SortAggregate(key=[k#4L], functions=[first(pad2#13, false)])' })], { detail: 'Exchange hashpartitioning(k#4L, 16), ENSURE_REQUIREMENTS, [plan_id=9]' })]);
    const right = codegen(read('')(exchangeOverAggregate));
    expect(diagnosed(finalPlan(join('Inner', plain(), right)), { config: low }).case).not.toBe('planShape');
  });

  it('blames a user repartition, and names a rebalance hint as one', () => {
    const user = diagnosed(finalPlan(join('Inner', side('REPARTITION_BY_COL'), plain())), { config: low });
    expect(user.case).toBe('userRepartition');
    expect(user.text).toMatch(/a repartition you wrote feeds the join/);
    expect(user.remediation[0].kind).toBe('code');
    const rebalance = diagnosed(finalPlan(join('Inner', plain(), side('REBALANCE_PARTITIONS_BY_COL'))), { config: low });
    expect(rebalance.text).toMatch(/a rebalance you wrote/);
  });

  it('blames the join type per Spark\'s splittable sides', () => {
    const plan = (/** @type {string} */ type) => finalPlan(join(type, plain(), plain()));
    for (const type of ['FullOuter', 'ExistenceJoin(exists#7)']) {
      const d = diagnosed(plan(type), { config: low });
      expect(d.case).toBe('joinType');
      expect(d.text).toMatch(/never splits either side/);
    }
    for (const [type, only, other] of [['LeftOuter', 'left', 'right'], ['LeftSemi', 'left', 'right'], ['LeftAnti', 'left', 'right'], ['RightOuter', 'right', 'left']]) {
      const d = diagnosed(plan(type), { config: low });
      expect(d.case).toBe('joinType');
      expect(d.text).toContain(`only the ${only} side of a ${type} join, so a skewed partition on the ${other} side stays whole`);
      // Swapping sides keeps the skewed table the null-supplying or filtering one: the advice is the hot key on its own.
      expect(d.text).not.toMatch(/rewrite the join|on the .* side of the join/);
      expect(d.text).toContain('join the hot key on its own and union the results');
      expect(d.remediation).toEqual([{ kind: 'code', surface: 'code', hint: `join the hot key on its own and union the results, or ${KEY_REMEDY}` }]);
    }
    for (const type of ['Inner', 'Cross']) expect(diagnosed(plan(type), { config: low }).case).toBe('notSplit');
  });

  it('says AQE skipped the split when an operator above the join needs its partitioning', () => {
    const j = join('Inner', plain(), plain());
    const withAbove = (/** @type {string} */ name, detail = name) => finalPlan(node(name, [node('WholeStageCodegen (5)', [j])], { detail }));
    for (const [name, detail, noun] of [
      ['SortAggregate', 'SortAggregate(key=[k#1L], functions=[max(pad#5)])', 'an aggregate'],
      ['Window', 'Window [row_number() ...]', 'a window'],
      ['SortMergeJoin', 'SortMergeJoin [k#1L], [k#8L], Inner', 'another join'],
    ]) {
      const d = diagnosed(withAbove(name, detail), { config: low });
      expect(d.case).toBe('extraShuffle');
      expect(d.text).toContain(`${noun} above the join needs the join's partitioning`);
      expect(d.remediation).toEqual([
      { kind: 'conf', surface: 'config', key: 'spark.sql.adaptive.forceOptimizeSkewedJoin', direction: 'set', suggested: true, alternative: 1 },
      { kind: 'code', surface: 'code', hint: KEY_REMEDY, alternative: 2 },
    ]);
    }
  });

  it('gives the key remedy instead of forceOptimizeSkewedJoin before Spark 3.3, which has no such property', () => {
    const aggregateOver = (/** @type {PlanNode} */ j) => finalPlan(node('SortAggregate', [node('WholeStageCodegen (5)', [j])], { detail: 'SortAggregate(key=[k#1L], functions=[max(pad#5)])' }));
    const extra = diagnosed(aggregateOver(join('Inner', plain(), plain())), { config: low, sparkVersion: '3.2.1' });
    expect(extra.case).toBe('extraShuffle');
    expect(extra.text).toContain('an aggregate above the join needs the join\'s partitioning');
    expect(extra.text).not.toContain('forceOptimizeSkewedJoin');
    expect(extra.remediation).toEqual([{ kind: 'code', surface: 'code', hint: KEY_REMEDY }]);
    const outer = diagnosed(aggregateOver(join('LeftOuter', plain(), plain())), { config: low, sparkVersion: '3.2.1' });
    expect(outer.case).toBe('joinType');
    expect(outer.text).toMatch(/if the skew is on the left side, AQE skipped it because an aggregate above the join/);
    expect(outer.text).not.toContain('forceOptimizeSkewedJoin');
    expect(outer.remediation.map((x) => x.kind)).toEqual(['code']);
    for (const value of ['false', 'true']) {
      const logged = diagnosed(aggregateOver(join('Inner', plain(), plain())), { config: { ...low, 'spark.sql.adaptive.forceOptimizeSkewedJoin': value }, sparkVersion: '3.2.1' });
      expect(logged.case).toBe('extraShuffle');
      expect(logged.remediation).toEqual([{ kind: 'code', surface: 'code', hint: KEY_REMEDY }]);
    }
  });

  it('reads a logged forceOptimizeSkewedJoin on a run with no recorded Spark version', () => {
    const above = finalPlan(node('SortAggregate', [node('WholeStageCodegen (5)', [join('Inner', plain(), plain())])], { detail: 'SortAggregate(key=[k#1L], functions=[max(pad#5)])' }));
    const unversioned = (/** @type {Record<string, string>} */ config) => present(diagnoseJoinSkew({
      plan: above, stageId: 4, readMax: 120 * MiB, readP50: 2 * MiB, conf: (key) => config[key], sparkVersion: null, keyRemedy: KEY_REMEDY,
    }));
    expect(unversioned({ 'spark.sql.adaptive.forceOptimizeSkewedJoin': 'true' }).case).toBe('notSplit');
    const notForced = unversioned({ 'spark.sql.adaptive.forceOptimizeSkewedJoin': 'false' });
    expect(notForced.case).toBe('extraShuffle');
    expect(notForced.remediation).toEqual([
      { kind: 'conf', surface: 'config', key: 'spark.sql.adaptive.forceOptimizeSkewedJoin', direction: 'set', suggested: true, alternative: 1 },
      { kind: 'code', surface: 'code', hint: KEY_REMEDY, alternative: 2 },
    ]);
    const unlogged = unversioned({});
    expect(unlogged.case).toBe('extraShuffle');
    expect(unlogged.remediation).toEqual([{ kind: 'code', surface: 'code', hint: KEY_REMEDY }]);
  });

  it('does not blame the extra shuffle for a partial aggregate, an exchange above, or a forced run', () => {
    const j = join('Inner', plain(), plain());
    const partial = finalPlan(node('SortAggregate', [node('WholeStageCodegen (5)', [j])], { detail: 'SortAggregate(key=[k#1L], functions=[partial_max(pad#5)])' }));
    expect(diagnosed(partial, { config: low }).case).toBe('notSplit');
    const exchanged = finalPlan(node('SortAggregate', [node('ShuffleQueryStage', [node('Exchange', [node('WholeStageCodegen (5)', [j])], { detail: 'Exchange hashpartitioning(k#1L, 16)' })])], { detail: 'SortAggregate(key=[k#1L], functions=[max(pad#5)])' }));
    expect(diagnosed(exchanged, { config: low }).case).toBe('notSplit');
    const above = finalPlan(node('SortAggregate', [node('WholeStageCodegen (5)', [j])], { detail: 'SortAggregate(key=[k#1L], functions=[max(pad#5)])' }));
    expect(diagnosed(above, { config: { ...low, 'spark.sql.adaptive.forceOptimizeSkewedJoin': 'true' } }).case).toBe('notSplit');
  });

  it('adds the extra-shuffle cause to a one-sided join type when an operator above needs the partitioning', () => {
    const above = finalPlan(node('SortAggregate', [node('WholeStageCodegen (5)', [join('LeftOuter', plain(), plain())])], { detail: 'SortAggregate(key=[k#1L], functions=[max(pad#5)])' }));
    const d = diagnosed(above, { config: low });
    expect(d.case).toBe('joinType');
    expect(d.text).toMatch(/only the left side.*if the skew is on the left side, AQE skipped it because an aggregate above the join/);
    expect(d.remediation.map((r) => [r.kind, r.alternative])).toEqual([['code', 1], ['conf', 2]]);
  });

  it('returns null when the plan cannot say', () => {
    const j = join('Inner', plain(), plain());
    expect(diagnose(null)).toBeNull();
    expect(diagnose(node('AdaptiveSparkPlan', [j], { detail: 'AdaptiveSparkPlan isFinalPlan=false' }))).toBeNull();
    expect(diagnose(node('SortMergeJoin', [], { detail: 'SortMergeJoin [k#1L], [k#4L], Inner' }))).toBeNull();
    // Joins tied to other stages only.
    expect(diagnose(finalPlan(j), { stageId: 9 })).toBeNull();
    // Two joins, none tied to a stage: no guess.
    const untied = (/** @type {number[] | null} */ stageIds) => join('Inner', plain(), plain(), { stageIds });
    expect(diagnose(finalPlan(node('SortMergeJoin', [node('InputAdapter', [untied(null)]), node('InputAdapter', [untied(null)])], { detail: 'SortMergeJoin [k#1L], [k#4L], Inner' })))).toBeNull();
  });

  it('reads the only join of a plan whose nodes carry no stage ids when the stage reads its shuffles', () => {
    const bytesPlan = finalPlan(join('Inner', side('ENSURE_REQUIREMENTS', null, 300 * MiB), side('ENSURE_REQUIREMENTS', null, 100 * MiB), { stageIds: null }));
    // The stage read what the join's two exchanges wrote.
    expect(diagnosed(bytesPlan, { config: low, stageShuffleReadBytes: 400 * MiB }).case).toBe('notSplit');
    // A stage that read something else (a later aggregate's shuffle) is not this join's.
    expect(diagnose(bytesPlan, { config: low, stageShuffleReadBytes: 20 * MiB })).toBeNull();
    expect(diagnose(bytesPlan, { config: low })).toBeNull();
    // Without sizes the plan cannot tie any stage to the join.
    expect(diagnose(finalPlan(join('Inner', plain(), plain(), { stageIds: null })), { config: low, stageShuffleReadBytes: 400 * MiB })).toBeNull();
    // An exchange that lists the stage ties it, whatever the bytes.
    const listed = finalPlan(join('Inner', side('ENSURE_REQUIREMENTS', null, null, [2, 4]), side('ENSURE_REQUIREMENTS', null, null, [3, 4]), { stageIds: null }));
    expect(diagnosed(listed, { config: low }).case).toBe('notSplit');
    expect(diagnose(listed, { config: low, stageId: 9 })).toBeNull();
  });

  it('prefers a join that split when a stage runs two', () => {
    const skewedRead = read('skewed');
    const split = join('Inner', side('ENSURE_REQUIREMENTS', skewedRead), plain(), { name: 'SortMergeJoin(skew=true)' });
    const unsplit = join('FullOuter', plain(), plain());
    const root = node('SortMergeJoin', [node('InputAdapter', [unsplit]), node('InputAdapter', [split])], { detail: 'SortMergeJoin [k#1L], [k#4L], Inner', stageIds: [4] });
    expect(diagnosed(finalPlan(root), { config: low }).case).toBe('split');
  });
});

describe('join recognition', () => {
  it('matches the join names Spark prints, with and without the skew marker', () => {
    expect(['SortMergeJoin', 'SortMergeJoin(skew=true)', 'ShuffledHashJoin', 'ShuffledHashJoin(skew=true)'].every(isSkewJoinNode)).toBe(true);
    expect(['BroadcastHashJoin', 'BroadcastNestedLoopJoin', 'HashAggregate'].some(isSkewJoinNode)).toBe(false);
  });
});

// Each log is a local Spark run with three queries over a key holding 60% of the rows, joined to a
// small table with broadcast off, 16 shuffle partitions and runtime skew settings: execution 0 an
// inner join AQE split, execution 1 a left outer join with the skew on the right side, execution 2
// an inner join whose big side went through repartition("k"). The queries and the way the logs were
// trimmed are in testing.md#test-fixtures.
const LOGS = [
  ['3.5.9', fileURLToPath(new URL('./fixtures/aqe-skew-spark-3.5.ndjson', import.meta.url))],
  ['4.0.4', fileURLToPath(new URL('./fixtures/aqe-skew-spark-4.0.ndjson', import.meta.url))],
];

describe.each(LOGS)('AQE skew handling in a real Spark %s log', (version, path) => {
  const loaded = analyzedRunFrom(path);
  /**
   * @param {import('../src/types.ts').AppModel} appModel
   * @param {number} executionId
   */
  const joinStageOf = (appModel, executionId) => present([...appModel.stages.values()]
    .filter((s) => s.sqlExecutionId === executionId).sort((a, b) => b.shuffleReadBytes - a.shuffleReadBytes)[0]);

  it('names the split, the join type and the user repartition from the final plans', async () => {
    const { appModel } = await loaded;
    expect(appModel.app?.sparkVersion).toBe(version);
    const diagnoseExecution = (/** @type {number} */ id) => {
      const sql = present(appModel.sql.get(id));
      const stage = joinStageOf(appModel, id);
      const config = overlayModifiedConfigs(appModel.app?.config, sql.modifiedConfigs);
      return present(diagnoseJoinSkew({
        plan: sql.planTree, stageId: stage.id, readMax: stage.shuffleReadMax, readP50: stage.shuffleReadP50,
        conf: (key) => effectiveSparkConf({ sparkVersion: version, properties: config }, key)?.value, sparkVersion: version, keyRemedy: KEY_REMEDY,
      }));
    };
    expect(diagnoseExecution(0).case).toBe('split');
    expect(diagnoseExecution(0).text).toMatch(/already split 1 skewed partition into \d+ tasks/);
    expect(diagnoseExecution(1)).toMatchObject({ case: 'joinType' });
    expect(diagnoseExecution(1).text).toContain('only the left side of a LeftOuter join');
    expect(diagnoseExecution(2).case).toBe('userRepartition');
  });

  it('carries the case on the skew and straggler findings, and as evidence', async () => {
    const { appModel, catalog: findings } = await loaded;
    const byStage = (/** @type {Finding['type']} */ type, /** @type {number} */ executionId) => present(
      findings.find((f) => f.type === type && 'stageId' in f && f.stageId === joinStageOf(appModel, executionId).id));
    const outer = byStage('skew', 1);
    expect(outer).toMatchObject({ origin: 'shuffleJoin', aqeSkew: 'joinType' });
    expect(outer.recommendation).toContain('LeftOuter');
    expect(outer.recommendation).not.toContain('already on');
    expect(byStage('skew', 2)).toMatchObject({ origin: 'shuffleJoin', aqeSkew: 'userRepartition' });
  });
});

describe('skew findings on a hand-built final plan', () => {
  /**
   * @param {PlanNode} planTree
   * @param {Record<string, string>} [modifiedConfigs]
   * @returns {Map<number, import('../src/types.ts').SqlExecution>}
   */
  const sqlOf = (planTree, modifiedConfigs) => new Map([[7, { id: 7, planTree, ...(modifiedConfigs ? { modifiedConfigs } : {}) }]]);
  const skewStage = makeTypedStage({
    sqlExecutionId: 7, id: 4, taskDurationP50: 100, taskDurationP95: 600, taskCount: 40, tailAttribution: dataTail(),
    shuffleReadBytes: 400 * MiB, shuffleReadP50: 2 * MiB, shuffleReadMax: 120 * MiB,
  });
  const run = (/** @type {ReturnType<typeof makeApp>} */ app, /** @type {Map<number, import('../src/types.ts').SqlExecution>} */ sql) => analyzedRunFrom({ app, stages: new Map([[4, skewStage]]), sql }).catalog;
  const plan = leftOnly();

  it('words a partition under the default threshold, and a lowered per-query one lets it through', () => {
    const app = makeApp({ config: {}, sparkVersion: '3.5.9' });
    const part = present(firstOfType(run(app, sqlOf(plan)), 'skew'));
    expect(part).toMatchObject({ origin: 'shuffleJoin', aqeSkew: 'belowThreshold' });
    expect(part.recommendation).toMatch(/under the 256MB.*lower the threshold for this query/);
    const lowered = present(firstOfType(run(app, sqlOf(plan, { 'spark.sql.adaptive.skewJoin.skewedPartitionThresholdInBytes': '4MB' })), 'skew'));
    expect(lowered.aqeSkew).toBe('notSplit');
  });

  it('keeps the enable advice when the execution turned skew-join handling off, and the AQE-off advice', () => {
    const app = makeApp({ config: {}, sparkVersion: '3.5.9' });
    const off = present(firstOfType(run(app, sqlOf(plan, { 'spark.sql.adaptive.skewJoin.enabled': 'false' })), 'skew'));
    expect(off.aqeSkew).toBeUndefined();
    expect(off.remediation).toEqual([{ kind: 'conf', surface: 'config', key: 'spark.sql.adaptive.skewJoin.enabled', direction: 'set', suggested: true }]);
    const aqeOff = present(firstOfType(run(makeApp({ config: { 'spark.sql.adaptive.enabled': 'false' }, sparkVersion: '3.5.9' }), sqlOf(plan)), 'skew'));
    expect(aqeOff.aqeSkew).toBeUndefined();
    expect(aqeOff.recommendation).toMatch(/AQE is off/);
  });

  it('puts the case on partitionSizing and straggler, and in the evidence report', () => {
    const app = makeApp({ config: {}, sparkVersion: '3.5.9' });
    // A P95 near the median keeps skew's gate shut, so the data-driven tail is straggler's.
    const stage = makeTypedStage({ ...skewStage, taskDurationP95: 100, taskDurationMax: 300, shuffleReadMax: 300 * MiB, stragglerCount: 8, speculativeTasks: 0 });
    const findings = analyzedRunFrom({ app, stages: new Map([[4, stage]]), sql: sqlOf(plan) }).catalog;
    expect(findings.find(isShuffleSkew)).toMatchObject({ origin: 'shuffleJoin', aqeSkew: 'notSplit' });
    expect(firstOfType(findings, 'straggler')).toMatchObject({ origin: 'shuffleJoin', aqeSkew: 'notSplit' });
  });

  it('does not call shuffle reads even when the tail is data skew in input or records', () => {
    const app = makeApp({ config: {}, sparkVersion: '3.5.9' });
    // Even shuffle-read bytes, but the slow tasks read 9x the data of the median task (records or input).
    const tailAttribution = { tasks: 4, excessMs: 1000, dataMs: 900, gcMs: 0, fetchWaitMs: 0, hostMs: 0, host: null, hostTasks: 0, dataRatio: 9, cpuPct: null };
    const even = makeTypedStage({ ...skewStage, shuffleReadP50: 10 * MiB, shuffleReadMax: 11 * MiB, tailAttribution });
    const f = present(firstOfType(analyzedRunFrom({ app, stages: new Map([[4, even]]), sql: sqlOf(plan) }).catalog, 'skew'));
    expect(f).toMatchObject({ cause: 'data', dataRatio: 9 });
    expect(f.aqeSkew).not.toBe('evenReads');
    expect(f.recommendation).not.toMatch(/shuffle reads are even|not partition-size skew/);
  });

  it('leaves the join diagnosis off a skewed stage that does not read the join\'s shuffles', () => {
    const app = makeApp({ config: {}, sparkVersion: '3.5.9' });
    // A single join with no stage ids; the join's exchanges wrote 400 MiB, a later aggregate's stage read 40 MiB.
    const unlinked = finalPlan(join('Inner', side('ENSURE_REQUIREMENTS', null, 300 * MiB), side('ENSURE_REQUIREMENTS', null, 100 * MiB), { stageIds: null }));
    const aggregate = makeTypedStage({ ...skewStage, id: 5, shuffleReadBytes: 40 * MiB });
    const f = firstOfType(analyzedRunFrom({ app, stages: new Map([[5, aggregate]]), sql: sqlOf(unlinked) }).catalog, 'skew');
    expect(f).toBeTruthy();
    expect(f?.aqeSkew).toBeUndefined();
    const reading = makeTypedStage({ ...skewStage, id: 5, shuffleReadBytes: 400 * MiB });
    expect(present(firstOfType(analyzedRunFrom({ app, stages: new Map([[5, reading]]), sql: sqlOf(unlinked) }).catalog, 'skew')).aqeSkew).toBeDefined();
  });

  it('leaves a duration tail over even shuffle reads with no data cause to straggler, with no skew-join advice', () => {
    const app = makeApp({ config: {}, sparkVersion: '3.5.9' });
    // eslint-disable-next-line no-unused-vars
    const { tailAttribution: _data, ...duration } = skewStage;
    const even = makeTypedStage({ ...duration, shuffleReadP50: 10 * MiB, shuffleReadMax: 11 * MiB });
    const findings = analyzedRunFrom({ app, stages: new Map([[4, even]]), sql: sqlOf(plan) }).catalog;
    expect(firstOfType(findings, 'skew')).toBeUndefined();
    const f = present(firstOfType(findings, 'straggler'));
    expect(f).toMatchObject({ cause: 'unattributed', remediation: undefined });
    expect(f.aqeSkew).toBeUndefined();
    expect(f.recommendation).not.toMatch(/skew-join|salt the key/);
  });
});
