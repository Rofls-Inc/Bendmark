import type { StepResult, Target } from '../api/types'

export interface StepPair {
  before: StepResult
  after: StepResult
  valid: boolean
}

export function pairSteps(before: StepResult[], after: StepResult[]): StepPair[] {
  const afterByLoad = new Map(after.map((step) => [stepKey(step), step]))
  const pairs: StepPair[] = []
  for (const step of before) {
    const match = afterByLoad.get(stepKey(step))
    if (match) {
      pairs.push({
        before: step,
        after: match,
        valid: [step, match].every((item) => item.skipped_count === 0 && item.request_count > 0),
      })
    }
  }
  return pairs
}

export function stepKey(step: StepResult): string {
  return `${step.target_rps}/${step.duration_seconds}`
}

export function sameRequest(before: Target, after: Target): boolean {
  const headers = (target: Target) => new Map(
    Object.entries(target.headers ?? {}).map(([name, value]) => [name.toLowerCase(), value]),
  )
  const left = headers(before)
  const right = headers(after)
  return before.method === after.method && before.url === after.url &&
    (before.body ?? '') === (after.body ?? '') && left.size === right.size &&
    [...left].every(([name, value]) => right.get(name) === value)
}
