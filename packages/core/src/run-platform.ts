// Which managed platform a run executed on, read once at parse time from the properties its
// driver logged. Only platforms whose identifying properties appear in public event logs are
// recognized: Amazon EMR (the EMR_RELEASE_LABEL system property) and Databricks on AWS
// (spark.databricks.clusterUsageTags.*). Anything else is no platform, never a guess.

export type PlatformId = 'emr' | 'databricks';
export type CpuArch = 'x86_64' | 'aarch64';

export interface RunPlatform {
  id: PlatformId;
  arch: CpuArch;
  /** The vendor's release name: the EMR release label, or the Databricks runtime as "major.minor". */
  runtime: string;
  major: number;
  minor: number;
  /** GPU runtime or GPU executors: Arm instance advice does not apply. */
  gpu: boolean;
  /** Databricks machine-learning runtime; false on EMR. */
  ml: boolean;
}

type Props = Readonly<Record<string, string>>;

const EMR_LABEL = /^emr-(\d+)\.(\d+)\.\d+$/;
// "13.3.x-aarch64-photon-scala2.12": runtime, then dash-separated variant flags, then the Scala build.
const DATABRICKS_RUNTIME = /^(\d+)\.(\d+)\.x-(.+)$/;

function archOf(osArch: string | undefined): CpuArch | null {
  if (osArch === 'amd64' || osArch === 'x86_64') return 'x86_64';
  if (osArch === 'aarch64' || osArch === 'arm64') return 'aarch64';
  return null;
}

function emrPlatform(spark: Props, system: Props): RunPlatform | null {
  const label = system['EMR_RELEASE_LABEL'];
  const match = label == null ? null : EMR_LABEL.exec(label);
  const arch = archOf(system['os.arch']);
  if (match == null || arch == null) return null;
  const gpu = spark['spark.executor.resource.gpu.amount'] != null
    || (spark['spark.plugins'] ?? '').includes('com.nvidia.spark.SQLPlugin');
  return { id: 'emr', arch, runtime: label!, major: Number(match[1]), minor: Number(match[2]), gpu, ml: false };
}

function databricksPlatform(spark: Props, system: Props): RunPlatform | null {
  // Databricks on Azure and GCP name no Arm option here, so only an AWS provider is recognized.
  if (spark['spark.databricks.clusterUsageTags.cloudProvider'] !== 'AWS') return null;
  const match = DATABRICKS_RUNTIME.exec(spark['spark.databricks.clusterUsageTags.sparkVersion'] ?? '');
  if (match == null) return null;
  const flags = match[3]!.split('-');
  return {
    id: 'databricks',
    arch: archOf(system['os.arch']) ?? (flags.includes('aarch64') ? 'aarch64' : 'x86_64'),
    runtime: `${match[1]}.${match[2]}`,
    major: Number(match[1]), minor: Number(match[2]),
    gpu: flags.includes('gpu'), ml: flags.includes('ml'),
  };
}

/** The platform the logged Spark and system properties identify, or null when they identify none. */
export function identifyRunPlatform(sparkProperties: Props, systemProperties: Props): RunPlatform | null {
  return emrPlatform(sparkProperties, systemProperties) ?? databricksPlatform(sparkProperties, systemProperties);
}
