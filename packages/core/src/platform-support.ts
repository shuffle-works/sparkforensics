// The date each managed-platform release leaves vendor support, copied from the vendors' lifecycle
// pages (read 2026-11-28). No network call at runtime: a release these tables do not list and the
// eos page does not cover has no known date and is never flagged.
//
// Amazon EMR, the "End of support start date" column (no support cases, fixes or patches after it):
//   https://docs.aws.amazon.com/emr/latest/ReleaseGuide/emr-standard-support.html
// Databricks Runtime, the "End-of-support date" columns (no support or fixes after it):
//   https://docs.databricks.com/aws/en/release-notes/runtime/
//   https://docs.databricks.com/aws/en/release-notes/runtime/eos
// The eos page's oldest row is 10.5. For older releases it states only "Databricks Runtime 10.4 LTS
// and earlier have reached end-of-life" and "Release notes for those versions have been removed from
// the documentation", with no date, so they get the day the page was read as the date by which
// support had ended. 18 LTS and 19 have no "major.minor.x" runtime string to match and are left out.
import type { RunPlatform } from './run-platform.ts';

// [major, first minor, last minor, first day without support]
type EmrSpan = readonly [major: number, fromMinor: number, toMinor: number, endOfSupport: string];

const EMR_END_OF_SUPPORT: readonly EmrSpan[] = [
  [4, 0, Infinity, '2026-09-01'],
  [5, 0, 35, '2026-09-01'],
  [5, 36, 36, '2027-06-30'],
  [6, 0, 5, '2026-09-01'],
  [6, 6, 15, '2027-06-30'],
  [7, 0, 10, '2027-08-31'],
  [7, 11, 11, '2027-11-04'],
  [7, 12, 12, '2027-11-22'],
  [7, 13, 13, '2028-04-21'],
  [7, 14, 14, '2028-09-09'],
];

const DATABRICKS_END_OF_SUPPORT: Readonly<Record<string, string>> = {
  '10.5': '2022-11-04',
  '11.0': '2022-12-16', '11.1': '2023-01-27', '11.2': '2023-03-07', '11.3': '2025-10-19',
  '12.0': '2023-06-15', '12.1': '2023-07-18', '12.2': '2026-03-01',
  '13.0': '2023-10-14', '13.1': '2023-12-01', '13.2': '2024-01-06', '13.3': '2026-08-22',
  '14.0': '2024-03-11', '14.1': '2025-02-12', '14.2': '2024-11-05', '14.3': '2027-02-01',
  '15.0': '2024-05-31', '15.1': '2024-10-30', '15.2': '2025-01-07', '15.3': '2025-01-07', '15.4': '2027-08-19',
  '16.0': '2025-05-11', '16.1': '2025-06-20', '16.2': '2025-08-05', '16.3': '2025-09-30', '16.4': '2028-05-09',
  '17.0': '2025-12-23', '17.1': '2026-02-01', '17.2': '2026-03-16', '17.3': '2028-10-22',
  '18.0': '2026-07-15', '18.1': '2026-09-11', '18.2': '2026-11-05',
};

// The day the eos page was read and confirmed "Databricks Runtime 10.4 LTS and earlier have reached end-of-life".
const DATABRICKS_EOL_CONFIRMED = '2026-11-28';

export interface SupportEnd {
  // The ISO date (UTC) from which the release is known to be out of vendor support.
  date: string;
  // True when the date is the vendor's own end-of-support date; false when it is only the day the
  // vendor page was read and confirmed the release had already reached end of life.
  vendorDate: boolean;
}

/** When this release left vendor support, or null when no vendor page gives or bounds the date. */
export function endOfSupport({ id, major, minor }: RunPlatform): SupportEnd | null {
  if (id === 'databricks') {
    const date = DATABRICKS_END_OF_SUPPORT[`${major}.${minor}`];
    if (date != null) return { date, vendorDate: true };
    return major < 10 || (major === 10 && minor <= 4) ? { date: DATABRICKS_EOL_CONFIRMED, vendorDate: false } : null;
  }
  const span = EMR_END_OF_SUPPORT.find(([m, from, to]) => m === major && minor >= from && minor <= to);
  return span == null ? null : { date: span[3], vendorDate: true };
}
