// The automatic daily check-in: what it decides before it touches the network.
//
// The claim itself lives in the application and the HTTP gateway; this module only answers
// whether the automatic check-in runs at all, so the decision can be tested without one.

import type { TuiDailyCheckinOutcome } from './application.js';
import { formatTuiDailyCheckinOutcome } from './presentation.js';

/** Why the automatic check-in did not claim anything. */
export type AutoCheckinSkipReason = 'disabled' | 'signed-out' | 'failed';

export type AutoCheckinDecision =
  | { readonly kind: 'skipped'; readonly reason: AutoCheckinSkipReason }
  | { readonly kind: 'claimed'; readonly outcome: TuiDailyCheckinOutcome };

export interface AutoCheckinOptions {
  /** Whether the user wants the automatic check-in at all. */
  readonly enabled: boolean;
  /** Whether a MiniMax account is signed in. A signed-out host is left alone. */
  readonly hasManagedAccountLogin: () => Promise<boolean>;
  /** Claims the reward and reports what happened. */
  readonly run: () => Promise<TuiDailyCheckinOutcome>;
}

/**
 * Claims the daily reward once, at startup.
 *
 * The automatic check-in never asks for a sign-in: a host without one is skipped rather than
 * interrupted by a login prompt the user did not ask for. A failure is reported as a skip too,
 * so a network problem at startup cannot hold the TUI hostage.
 */
export async function runAutoDailyCheckin(
  options: AutoCheckinOptions,
): Promise<AutoCheckinDecision> {
  if (!options.enabled) return { kind: 'skipped', reason: 'disabled' };
  let signedIn = false;
  try {
    signedIn = await options.hasManagedAccountLogin();
  } catch {
    return { kind: 'skipped', reason: 'signed-out' };
  }
  if (!signedIn) return { kind: 'skipped', reason: 'signed-out' };
  try {
    const outcome = await options.run();
    return { kind: 'claimed', outcome };
  } catch {
    return { kind: 'skipped', reason: 'failed' };
  }
}

/**
 * What to tell the user about the outcome, if anything.
 *
 * Only a claim that won points is worth a line: a host that already claimed today, or that
 * is signed out, has nothing new to say.
 */
export function autoCheckinAnnouncement(decision: AutoCheckinDecision): string | undefined {
  if (decision.kind !== 'claimed' || decision.outcome.status !== 'claimed') return undefined;
  return formatTuiDailyCheckinOutcome(decision.outcome);
}