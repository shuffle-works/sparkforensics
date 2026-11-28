// Constructors for the structured `remediation` a detector attaches next to its prose
// `recommendation`: only where the detector already names the Spark property, never an invented one.
import type { CodeRemediation, ConfRemediation } from './finding-types.ts';

type Suggested = ConfRemediation['suggested'];

// Properties that size the cluster resources a job asks for, so changing one is a capacity decision.
const INFRA_KEY = /^spark\.(?:executor|driver)\.(?:memory|cores|instances|memoryOverhead)$|^spark\.dynamicAllocation\.(?:min|max|initial)Executors$/;

function confSurface(key: string): ConfRemediation['surface'] {
  return INFRA_KEY.test(key) ? 'infra' : 'config';
}

/** The property should be raised; `suggested` is the value when the detector computed one. */
export function increaseConf(key: string, suggested: Suggested = null): ConfRemediation {
  return { kind: 'conf', surface: confSurface(key), key, direction: 'increase', suggested };
}

/** The property should be lowered; `suggested` is the value when the detector computed one. */
export function decreaseConf(key: string, suggested: Suggested = null): ConfRemediation {
  return { kind: 'conf', surface: confSurface(key), key, direction: 'decrease', suggested };
}

/** The property should take a specific value (a switch or a class name), not move up or down. */
export function setConf(key: string, suggested: Suggested = null): ConfRemediation {
  return { kind: 'conf', surface: confSurface(key), key, direction: 'set', suggested };
}

/** No property fixes it: the job's code or data has to change, as `hint` says. */
export function codeFix(hint: string): CodeRemediation {
  return { kind: 'code', surface: 'code', hint };
}
