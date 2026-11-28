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

/** One option of a finding's alternatives: the entries it applies together. */
export interface PatchOption {
  /** `value` is null where the detector computes none. */
  properties: { key: string; value: string | null }[];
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
  /** Properties a remediation names without a value: the patch cannot set them. */
  withoutValue: string[];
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
  /** Properties the platform cannot take, so `text` leaves them out. */
  skipped: SkippedProperty[];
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
function glueText(properties: PatchProperty[]): { text: string; skipped: SkippedProperty[] } {
  const skipped: SkippedProperty[] = [];
  const usable = properties.filter(({ key, value }) => {
    if (GLUE_WORKER_SIZED.has(key)) skipped.push({ key, reason: 'Glue sets it from the worker type and worker count' });
    else if (/\s/.test(value)) skipped.push({ key, reason: 'its value has whitespace, which a Glue --conf value cannot carry' });
    else return true;
    return false;
  });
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

export function renderConfigPatch(patch: ConfigPatch, platform: ConfigPatchPlatform): RenderedConfigPatch {
  const { properties } = patch;
  switch (platform) {
    case 'spark-submit':
      return { platform, text: sparkSubmitText(properties), skipped: [] };
    case 'glue':
      return { platform, ...glueText(properties) };
    case 'emr-serverless':
      return { platform, text: emrServerlessText(properties), skipped: [] };
  }
}
