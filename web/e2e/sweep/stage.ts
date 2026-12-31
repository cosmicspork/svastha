// How a state stages a failure, and how the staging is undone. No Playwright
// import at runtime, so the unit tests can drive it.
import type { SweepState } from './manifest'

export type Cleanup = () => Promise<void>

/** Stage, shoot, undo. The undo runs whether or not the shot worked, so one
 * failed shot cannot leave the next state a broken relay or an offline page. */
export async function staged<T>(
  arrange: () => Promise<Cleanup | void>,
  shoot: () => Promise<T>,
): Promise<T> {
  const cleanup = await arrange()
  try {
    return await shoot()
  } finally {
    await cleanup?.()
  }
}

/** The recorded errors a state did not say it would cause. */
export function unexpected(found: Iterable<string>, expected: RegExp[] = []): string[] {
  // `search` rather than `test`: a /g pattern keeps its position between tests
  // and would let every other match through.
  return [...found].filter((entry) => !expected.some((pattern) => entry.search(pattern) !== -1))
}

/** Whether a run has to build the full synthetic vault, which takes minutes. */
export function needsVault(states: Pick<SweepState, 'context' | 'route'>[]): boolean {
  return states.some((s) => (s.context ?? 'vault') === 'vault' || /\{\w+\}/.test(s.route))
}
