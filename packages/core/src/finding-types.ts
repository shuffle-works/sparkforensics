// The finding shapes. Each detector folder (detectors/<type>/detect.ts) declares its own members:
// `<Type>Evidence` is the public part, the fields the evidence report publishes (the folder's
// `evidenceKeys` must list every one of them), and anything declared only on `<Type>Finding` is
// internal, read by another core module (the impact estimator, mostly) and never published.
// Renaming or removing an evidence field is a breaking change to the report and needs an
// EVIDENCE_SCHEMA_VERSION bump.
//
// This module holds what several detectors share, re-exports every member from detectors/index.ts
// so the `types` entry point exports them, and assembles `Finding`, a union discriminated on `type`,
// from each folder's `emits`. `FindingType` (detectors.ts) derives the same set from `DETECTORS`'
// `emits` lists, and a compile-time check there keeps the two equal.

import type detectFolders from './detectors/index.ts';
import type { UnionToIntersection } from './detectors/types.ts';

/** One concrete change a finding's fix makes, alongside its prose `recommendation`. Entries
 * without `alternative` are applied together. Entries with it are the options of a recommendation
 * worded as alternatives ("either ... or"), as an idle-capacity finding does with dynamic
 * allocation off: entries that share the number form one option, and a consumer applies one option. */
export type Remediation = ConfRemediation | CodeRemediation;

/** Where a fix is applied, which says how much review it needs. `config` is a job-level Spark
 * property, `infra` is capacity (executor and driver size, executor counts), `data` is the layout
 * or statistics of the tables the job reads, and `code` is the job's own code. */
export type RemediationSurface = 'config' | 'infra' | 'data' | 'code';

interface RemediationOption {
  /** The 1-based option this entry belongs to, set only when the finding offers two or more. */
  alternative?: number;
}

/** A Spark property the detector already names; `suggested` is null when it computes no value.
 * Sizes carry a Spark unit suffix ("384m"), counts are plain numbers, switches are booleans. */
export interface ConfRemediation extends RemediationOption {
  kind: 'conf';
  surface: 'config' | 'infra';
  key: string;
  direction: 'increase' | 'decrease' | 'set';
  suggested: number | string | boolean | null;
}

/** A fix no Spark property makes: the job's code or data has to change. `hint` is the same
 * wording the finding's `recommendation` gives. */
export interface CodeRemediation extends RemediationOption {
  kind: 'code';
  surface: 'code' | 'data';
  hint: string;
}

/** A conf entry the remediation validation pass (remediation-validation.ts) removed from the
 * finding, and why, so code that reads a property's absence from `remediation` can tell it apart
 * from a property the detector left out on purpose. `cause` is 'ineffective' when the run's Spark
 * version or deployment mode makes the property a no-op, 'conflict' when another finding's
 * remediation pushes it the other way. `replacedBy` names the property the remediation changes
 * instead, when one takes the removed property's place on the run. */
export interface RemovedRemediation {
  key: string;
  cause: 'ineffective' | 'conflict';
  reason: string;
  replacedBy?: string;
}

/** One overridden threshold: the value the detector ran with, and its specification default. */
export interface TunedThreshold {
  value: number | readonly number[];
  default: number | readonly number[];
}

export type TunedThresholds = Readonly<Record<string, TunedThreshold>>;

// A failed or retried task attempt, as a stage keeps a bounded sample of them.
export interface TaskAttemptSample {
  taskId: number | null;
  attemptNumber: number;
  host: string;
  executorId: string;
  reason: string | null;
  // ExecutorLostFailure attempts only: Spark's loss reason and whether the loss counts toward
  // spark.task.maxFailures (exitCausedByApp true) or not (false).
  lossReason?: string | null;
  exitCausedByApp?: boolean | null;
  peakExecMem: number;
  memSpilled: number;
  shuffleWrite: number;
}

/** What a skewed stage reads, which decides the fix: 'shuffleJoin' (a shuffle feeding a join, where
 * AQE skew-join handling applies), 'inputScan' (uneven input files) or 'other'. */
export type SkewOrigin = 'shuffleJoin' | 'inputScan' | 'other';

/** What AQE skew-join handling did for a 'shuffleJoin' stage, read from the final plan and the
 * effective conf: 'split' (it split the skewed partition, so the rest is not join skew),
 * 'evenReads' (the shuffle reads are even, so no partition is skewed for AQE to split),
 * 'belowThreshold' (the partition is under the effective skew threshold or factor), 'planShape' (an
 * operator sits between the join and its shuffle), 'userRepartition' (the shuffle is an explicit
 * repartition), 'joinType' (the join type does not let AQE split the skewed side),
 * 'extraShuffle' (splitting would add a shuffle for the operator above the join) or 'notSplit'
 * (nothing in the log explains it). */
export type AqeSkewCase = 'split' | 'evenReads' | 'belowThreshold' | 'planShape' | 'userRepartition' | 'joinType' | 'extraShuffle' | 'notSplit';

/** What a stage reads, by the dominant side: a shuffle, input files, or neither. */
export type StageReads = 'shuffle' | 'input' | 'other';

/** Why a shuffle finding's partition-count advice is or is not given: 'raise' (the property limits
 * the stage), 'sufficient' (tasks are already a good size), 'aqeCoalesced' (AQE merged the
 * partitions, so the advisory size is the lever) or 'ownPartitioning' (the property did not size
 * the stage, so the stage's own repartition(n) or RDD parallelism is the lever). */
export type ShufflePartitions = 'raise' | 'sufficient' | 'aqeCoalesced' | 'ownPartitioning';

/** Why a stage's slow tail is slow (attributeTail in stage-quantiles.ts). 'data': the slow tasks
 * read far more than the median task, so run time follows data volume. 'gc', 'fetchWait' and
 * 'host': the tail's extra time is GC, shuffle fetch wait, or tasks piled on one host.
 * 'unexplained': the slow tasks read no more than the median and none of those accounts for their
 * time. 'unattributed': the stage has no data volume to compare and what data, GC, fetch wait and
 * host do not explain is the largest share (or the stage has no tail attribution), so only the
 * duration is known. */
export type TailCause = 'data' | 'gc' | 'fetchWait' | 'host' | 'unexplained' | 'unattributed';

/** Every key of any member of a union: `keyof` alone sees only the keys the members share. */
export type AllKeys<U> = U extends unknown ? keyof U : never;

export type * from './detectors/index.ts';

/** The finding member for one `type`. */
export type FindingOf<T extends Finding['type']> = Extract<Finding, { type: T }>;


/** What every detector emits, merged from the detector folders. */
type Emitted = UnionToIntersection<(typeof detectFolders)[number]['emits']>;

/** Public evidence fields per finding type: what a report row's `evidence` carries. */
export type FindingEvidenceMap = { [T in keyof Emitted]: Emitted[T]['evidence'] };

export type Finding = Emitted[keyof Emitted]['finding'];
