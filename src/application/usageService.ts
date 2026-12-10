/**
 * @file Decides what to show: live quota, the local fallback, or an error.
 *
 * This is the whole refresh decision, kept free of `vscode` so every branch is unit-tested.
 * The VS Code controller only schedules calls to {@link UsageService.resolve} and renders
 * the result.
 */

import { hasAnyWindow } from '../domain/usageResponse';
import type { UsageState } from '../domain/types';
import { UsageApiError } from './errors';
import type { AccessTokenProvider, Logger, UsageEstimator, UsageFetcher } from './ports';

/** Upper bound on how much of an unrecognised response body is written to the log. */
const MAX_LOGGED_BODY_CHARS = 1_000;

/**
 * Minimum backoff after a 429.
 *
 * Observed in practice: polling every 60s drew a 429 on roughly every other request, and backoff
 * never engaged when it honoured `Retry-After` alone, because the server sends `0`. So a
 * server value can lengthen the wait but never shorten it below this.
 */
const MIN_RATE_LIMIT_BACKOFF_SECONDS = 180;

/** Collaborators of {@link UsageService}. */
export interface UsageServiceDeps {
  readonly credentials: AccessTokenProvider;
  readonly api: UsageFetcher;
  readonly estimator: UsageEstimator;
  readonly log: Logger;
  /**
   * Short random id for this VS Code window, written on every request line so the log can
   * tell windows apart. Each window runs its own extension host and polls on its own, so
   * several open windows share one rate limit; this id is how that can be checked in the log.
   */
  readonly windowId?: string;
}

/** Turns credentials, the usage endpoint and local logs into a single {@link UsageState}. */
export class UsageService {
  constructor(private readonly deps: UsageServiceDeps) {}

  /**
   * Resolves the state to display.
   *
   * Order of preference: live quota → local estimate (with the reason live failed) →
   * error. A missing login short-circuits to `noCredentials`, since the fallback would only
   * hide the real problem.
   *
   * @param now - Reference time for `fetchedAt` and the local estimate; injectable for tests.
   */
  async resolve(now: Date = new Date()): Promise<UsageState> {
    const { credentials, api, estimator, log, windowId } = this.deps;

    const token = await credentials.getAccessToken();
    if (!token) {
      log.warn('No access token in the macOS Keychain or ~/.claude/.credentials.json');
      return { kind: 'noCredentials' };
    }

    let reason: string;
    let retryAfterSeconds: number | undefined;
    try {
      const snapshot = await api.fetchUsage(token);
      log.info(formatRequestLine(windowId, '200'));
      if (hasAnyWindow(snapshot)) return { kind: 'live', snapshot, fetchedAt: now };
      reason = 'usage endpoint returned an unrecognised response';
      log.warn(
        `Unrecognised usage response: ${JSON.stringify(snapshot.raw).slice(0, MAX_LOGGED_BODY_CHARS)}`,
      );
    } catch (err) {
      reason = describeFailure(err);
      retryAfterSeconds = rateLimitBackoffSeconds(err);
      log.info(
        formatRequestLine(
          windowId,
          err instanceof UsageApiError && err.status !== undefined ? String(err.status) : 'error',
          err instanceof UsageApiError ? err.retryAfterSeconds : undefined,
        ),
      );
      const retryAfter =
        err instanceof UsageApiError && err.retryAfterSeconds !== undefined
          ? ` (Retry-After: ${err.retryAfterSeconds}s)`
          : '';
      log.warn(`Usage request failed: ${err instanceof Error ? err.message : String(err)}${retryAfter}`);
    }

    const estimate = await estimator.estimateToday(now);
    return estimate
      ? { kind: 'fallback', estimate, reason, retryAfterSeconds }
      : { kind: 'error', message: reason, retryAfterSeconds };
  }
}

/**
 * One machine-readable line per usage request, for diagnosing rate limits across windows.
 *
 * Format: `request window=<id> status=<code|error> retry_after=<seconds|->`. The log's own
 * timestamp gives the time. Contains no token and no response body.
 *
 * @param windowId - This window's id, or `-` when none was supplied.
 * @param status - HTTP status as text, or `error` for a network or parse failure.
 * @param retryAfterSeconds - The server's `Retry-After`, if it sent one.
 */
export function formatRequestLine(
  windowId: string | undefined,
  status: string,
  retryAfterSeconds?: number,
): string {
  const retry = retryAfterSeconds === undefined ? '-' : String(retryAfterSeconds);
  return `request window=${windowId ?? '-'} status=${status} retry_after=${retry}`;
}

/**
 * How long to back off after a failure, if it was a rate limit.
 *
 * @returns Seconds to wait: the server's `Retry-After` or {@link MIN_RATE_LIMIT_BACKOFF_SECONDS},
 *   whichever is longer. `undefined` for a failure that isn't a rate limit, which the normal
 *   poll interval already handles.
 */
export function rateLimitBackoffSeconds(err: unknown): number | undefined {
  if (!(err instanceof UsageApiError) || !err.isRateLimited) return undefined;
  return Math.max(err.retryAfterSeconds ?? 0, MIN_RATE_LIMIT_BACKOFF_SECONDS);
}

/**
 * Turns a refresh failure into a short, actionable message for the tooltip.
 *
 * @param err - Whatever the fetch rejected with.
 * @returns A message that never contains the token.
 */
export function describeFailure(err: unknown): string {
  if (err instanceof UsageApiError) {
    if (err.isAuthFailure) return 'login rejected — run `claude` to refresh it';
    if (err.status === 429) return 'rate-limited by the usage endpoint';
    return err.message;
  }
  return err instanceof Error ? err.message : String(err);
}
