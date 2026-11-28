import { listRunsShs, type RunListEntry } from './list-runs.ts';
import { normalizeBaseUrl } from './shs-request.js';

/** The run to compare against, in the shape of an SHS run source. */
export interface BaselineSource { shsBaseUrl: string; appId: string; attemptId?: string }

export interface BaselineSelection {
  /** The History Server the lookup listed. */
  shsBaseUrl: string;
  /** Present when an earlier run of the same job was found. */
  baseline?: BaselineSource;
  /** One sentence naming the matching rule and what it found, or why nothing fit. */
  reason: string;
}

// A listing has no upper bound the server advertises, so ask for everything it holds.
const ALL_APPLICATIONS = Number.MAX_SAFE_INTEGER;

/**
 * Picks the regression baseline for one run on a History Server: the most recent completed
 * application that has the same application name and started before the run. The listing is the
 * only data used, because the application name and start time are what a History Server
 * lists for every run. An application's most recent attempt stands for it.
 */
export async function findShsBaseline(
  run: { shsBaseUrl: string; appId: string; attemptId?: string },
  opts?: { fetchImpl?: typeof fetch },
): Promise<BaselineSelection> {
  const { runs } = await listRunsShs({ shsBaseUrl: run.shsBaseUrl, maxResults: ALL_APPLICATIONS }, opts);
  // listRunsShs refused an invalid URL above, so the normalized form exists.
  const shsBaseUrl = normalizeBaseUrl(run.shsBaseUrl) ?? run.shsBaseUrl;
  const none = (reason: string): BaselineSelection => ({ shsBaseUrl, reason });

  const candidate = runs.find((r) => r.appId === run.appId);
  if (!candidate) return none(`No baseline: application ${run.appId} is not in the application list of the History Server.`);
  if (!candidate.name) return none(`No baseline: application ${run.appId} has no application name, so no other run can be matched to it as the same job.`);
  const startedAt = candidate.startTime ? Date.parse(candidate.startTime) : Number.NaN;
  if (Number.isNaN(startedAt)) return none(`No baseline: application ${run.appId} has no start time to look before.`);

  const earlier = runs
    .filter((r): r is RunListEntry & { startTime: string } => r.appId !== candidate.appId && r.name === candidate.name
      && r.completed === true && r.startTime !== undefined && Date.parse(r.startTime) < startedAt)
    .sort((a, b) => Date.parse(b.startTime) - Date.parse(a.startTime));
  const [latest] = earlier;
  if (!latest) {
    return none(`No baseline: the History Server lists no completed application named "${candidate.name}" that started before ${candidate.startTime}.`);
  }

  const attemptId = 'attemptId' in latest.source ? latest.source.attemptId : undefined;
  return {
    shsBaseUrl,
    baseline: { shsBaseUrl, appId: latest.appId, ...(attemptId ? { attemptId } : {}) },
    reason: `Baseline ${latest.appId}: the most recent of ${earlier.length} completed application${earlier.length === 1 ? '' : 's'} named "${candidate.name}" that started before ${candidate.startTime} (it started ${latest.startTime}).`,
  };
}


const REDACTED_SHS = 'redacted-shs';

/**
 * The `redact` form of a selection: the History Server URL and the baseline's app id become fixed
 * pseudonyms, and the reason names no application, job name or start time.
 */
export function redactBaselineSelection(selection: BaselineSelection): BaselineSelection {
  if (!selection.baseline) {
    return { shsBaseUrl: REDACTED_SHS, reason: 'No baseline: no earlier completed application of the same job could be matched on the History Server.' };
  }
  const { attemptId } = selection.baseline;
  return {
    shsBaseUrl: REDACTED_SHS,
    baseline: { shsBaseUrl: REDACTED_SHS, appId: 'baseline', ...(attemptId ? { attemptId } : {}) },
    reason: 'Baseline: the most recent completed application with the same application name that started before the run.',
  };
}
