// Renders the Spark properties a run's remediations name as a patch for one platform. Pure text
// work over the properties buildConfigPatch (config-patch.ts) collected, so a viewer can switch
// platform without any analysis.

export const CONFIG_PATCH_PLATFORMS = ['spark-submit', 'glue', 'emr-serverless'] as const;
export type ConfigPatchPlatform = (typeof CONFIG_PATCH_PLATFORMS)[number];

export const CONFIG_PATCH_PLATFORM_LABELS: Record<ConfigPatchPlatform, string> = {
  'spark-submit': 'spark-submit',
  glue: 'AWS Glue',
  'emr-serverless': 'EMR Serverless',
};

export interface PatchProperty {
  key: string;
  /** The value as Spark reads it from a configuration file: a string. */
  value: string;
}

/** A property two findings set to different values. The higher-ranked finding's value is in the
 * patch; `dropped` holds the others. */
export interface PatchConflict {
  key: string;
  kept: string;
  dropped: string[];
}

/** Which way a remediation moves a property, as `ConfRemediation.direction` gives it. */
export type PatchDirection = 'increase' | 'decrease' | 'set';

/** A property a remediation names without a computed value, and the way to move it. */
export interface UnvaluedProperty {
  key: string;
  direction: PatchDirection;
}

const DIRECTION_VERBS: Record<PatchDirection, string> = { increase: 'raise', decrease: 'lower', set: 'set' };

/** The verb for a property without a value: "raise", "lower" or "set". */
export function directionVerb(direction: PatchDirection): string {
  return DIRECTION_VERBS[direction];
}

/** One option of a finding's alternatives: the entries it applies together. */
export interface PatchOption {
  /** `value` is null where the detector computes none; `direction` then says which way to move it. */
  properties: { key: string; value: string | null; direction: PatchDirection }[];
  /** Changes to the job's code or data, worded as the recommendation words them. */
  codeChanges: string[];
}

/** A finding whose recommendation offers alternatives ("either ... or"): apply one option. */
export interface PatchChoice {
  findingType: string;
  /** The stage the finding is on; null for a run-wide finding. */
  stageId: number | null;
  options: PatchOption[];
}

/** The properties a run's remediations ask to change, in finding rank order. */
export interface ConfigPatch {
  properties: PatchProperty[];
  /** Properties a remediation names without a value, with their direction: the patch cannot set them. */
  withoutValue: UnvaluedProperty[];
  conflicts: PatchConflict[];
  /** Alternatives to choose from. Their properties are in neither `properties` nor a rendered patch. */
  alternatives: PatchChoice[];
}

export interface SkippedProperty {
  key: string;
  reason: string;
}

/** Names a choice's finding and, for a per-stage finding, its stage: "spill on stage 3". */
export function patchChoiceSubject({ findingType, stageId }: PatchChoice): string {
  return stageId === null ? findingType : `${findingType} on stage ${stageId}`;
}

export interface RenderedConfigPatch {
  platform: ConfigPatchPlatform;
  /** Copy-ready text: `--conf` flags, a Glue arguments JSON object, or EMR Serverless JSON with a
   * `sparkSubmitParameters` string and an `applicationConfiguration` list. Empty when no property
   * can be applied. */
  text: string;
  /** Properties the platform cannot take, so `text` leaves them out. On Glue this includes the
   * worker-sized names in `withoutValue`. */
  skipped: SkippedProperty[];
  /** Properties in `alternatives` options the platform cannot take, by the same rules as `skipped`. */
  skippedInAlternatives: SkippedProperty[];
}

// Glue sets these from the worker type and worker count, so a job parameter does not size them.
const GLUE_WORKER_SIZED = new Set([
  'spark.executor.memory', 'spark.executor.cores', 'spark.executor.instances', 'spark.driver.memory', 'spark.driver.cores',
]);

const SAFE_SHELL_WORD = /^[\w@%+=:,./-]+$/;

function shellQuote(word: string): string {
  return SAFE_SHELL_WORD.test(word) ? word : `'${word.replaceAll("'", "'\\''")}'`;
}

function sparkSubmitText(properties: PatchProperty[]): string {
  return properties.map(({ key, value }) => `--conf ${shellQuote(`${key}=${value}`)}`).join(' \\\n');
}

// Glue keeps one value per job parameter, so one `--conf` value chains the properties with ` --conf `.
// The value is split on spaces, which leaves no way to carry a value that has one.
function glueSkipReason(key: string, value: string | null): string | null {
  if (GLUE_WORKER_SIZED.has(key)) return 'Glue sets it from the worker type and worker count';
  if (value !== null && /\s/.test(value)) return 'its value has whitespace, which a Glue --conf value cannot carry';
  return null;
}

// A worker-sized property without a computed value is skipped too: Glue sizes it whatever the value.
function glueText(properties: PatchProperty[], withoutValue: UnvaluedProperty[]): { text: string; skipped: SkippedProperty[] } {
  const skipped: SkippedProperty[] = [];
  const usable = properties.filter(({ key, value }) => {
    const reason = glueSkipReason(key, value);
    if (reason) skipped.push({ key, reason });
    return reason === null;
  });
  for (const { key } of withoutValue) {
    const reason = glueSkipReason(key, null);
    if (reason && !skipped.some((s) => s.key === key)) skipped.push({ key, reason });
  }
  if (usable.length === 0) return { text: '', skipped };
  const chained = usable.map(({ key, value }) => `${key}=${value}`).join(' --conf ');
  return { text: JSON.stringify({ '--conf': chained }, null, 2), skipped };
}

// `sparkSubmitParameters` is one plain string that EMR Serverless splits on spaces, so it has no
// shell quoting and leaves out a value with whitespace; `applicationConfiguration` carries every property.
function emrServerlessText(properties: PatchProperty[]): string {
  if (properties.length === 0) return '';
  const sparkSubmitParameters = properties
    .filter(({ value }) => !/\s/.test(value))
    .map(({ key, value }) => `--conf ${key}=${value}`)
    .join(' ');
  const props = Object.fromEntries(properties.map(({ key, value }) => [key, value]));
  return JSON.stringify({
    sparkSubmitParameters,
    applicationConfiguration: [{ classification: 'spark-defaults', properties: props }],
  }, null, 2);
}

// Only Glue refuses properties, so the other platforms skip nothing in the alternatives either.
function glueSkippedInAlternatives(alternatives: PatchChoice[]): SkippedProperty[] {
  const skipped = new Map<string, SkippedProperty>();
  for (const { key, value } of alternatives.flatMap((choice) => choice.options.flatMap((option) => option.properties))) {
    const reason = glueSkipReason(key, value);
    if (reason && !skipped.has(key)) skipped.set(key, { key, reason });
  }
  return [...skipped.values()];
}

export function renderConfigPatch(patch: ConfigPatch, platform: ConfigPatchPlatform): RenderedConfigPatch {
  const { properties, withoutValue, alternatives } = patch;
  switch (platform) {
    case 'spark-submit':
      return { platform, text: sparkSubmitText(properties), skipped: [], skippedInAlternatives: [] };
    case 'glue':
      return { platform, ...glueText(properties, withoutValue), skippedInAlternatives: glueSkippedInAlternatives(alternatives) };
    case 'emr-serverless':
      return { platform, text: emrServerlessText(properties), skipped: [], skippedInAlternatives: [] };
  }
}
