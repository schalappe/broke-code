/**
 * @module rateLimit
 * The rate limit wait: how long a chat request answered by HTTP 429 waits before it is sent again, read from what the
 * provider says about its limit's reset, else a doubling backoff. Pure; the client sleeps and sends.
 */

/** HTTP status of a rate limit refusal (RFC 6585). */
export const RATE_LIMITED = 429;
/** Longest time one request waits on rate limits, all its waits added; a longer wait reports the 429 instead. */
export const RATE_LIMIT_MAX_WAIT_MS = 5 * 60_000;
/** First wait when the provider says nothing about the reset; doubled at each 429 that follows. */
const BACKOFF_MS = 10_000;
/** Added to a reset the provider names: its clock and this machine's may differ by a little. */
const MARGIN_MS = 1_000;

/** An HTTP date as IMF-fixdate ("Wed, 02 Dec 2026 10:24:49 GMT") or the obsolete RFC 850 form (RFC 9110 5.6.7). */
const HTTP_DATE = /^[A-Za-z]{3,9}, \d{2}[ -][A-Za-z]{3}[ -]\d{2}(?:\d{2})? \d{2}:\d{2}:\d{2} GMT$/;

/**
 * When the provider says its limit resets, in epoch milliseconds, `undefined` when it says nothing readable. `now`:
 * when the response arrived, what a delay counts from. Read in order: the `Retry-After` header, seconds or an HTTP date
 * (RFC 9110 10.2.3), any other value being ignored; a reset time in the body with an explicit
 * UTC zone ("Limit resets at: 2026-12-02 10:24:49 UTC", as LiteLLM-style gateways word it); a delay in the body
 * ("Please try again in 6.5s", as OpenAI words it).
 */
export function resetTime(retryAfter: string | undefined, body: string, now: number): number | undefined {
  const header = retryAfter?.trim() ?? "";
  if (/^\d+$/.test(header)) return now + Number(header) * 1000;
  // [!]: `Date.parse` reads far more than an HTTP date ("6.5" is a day in 2001) -> check the shape first.
  const date = HTTP_DATE.test(header) ? Date.parse(header) : Number.NaN;
  if (!Number.isNaN(date)) return date;
  const stamp = /resets? at:?\s*(\d{4}-\d{2}-\d{2})[ T](\d{2}:\d{2}:\d{2}(?:\.\d+)?)\s*(?:UTC|Z)\b/i.exec(body);
  if (stamp) {
    const parsed = Date.parse(`${stamp[1]}T${stamp[2]}Z`);
    if (!Number.isNaN(parsed)) return parsed;
  }
  const delay = /try again in\s*(\d+(?:\.\d+)?)\s*(ms|s)\b/i.exec(body);
  if (delay) return now + Number(delay[1]) * (delay[2]!.toLowerCase() === "ms" ? 1 : 1000);
  return undefined;
}

/**
 * How long to wait before sending again after the 429 number `attempt` (0 for the first) of one request: until the
 * named reset plus a margin, at least the margin, else the backoff for that attempt. `undefined` when the wait would
 * bring the request's waits, `waited` before it, over `RATE_LIMIT_MAX_WAIT_MS`: the limit lasts longer than is worth
 * holding the reply for, so the 429 is reported.
 */
export function rateLimitWait(
  reset: number | undefined,
  now: number,
  attempt: number,
  waited: number,
): number | undefined {
  const wait = reset === undefined ? BACKOFF_MS * 2 ** attempt : Math.max(reset - now, 0) + MARGIN_MS;
  return waited + wait > RATE_LIMIT_MAX_WAIT_MS ? undefined : wait;
}

/** Resolve after `ms`, or at once when `signal` aborts; true when the whole wait ran. */
export function sleep(ms: number, signal: AbortSignal): Promise<boolean> {
  if (signal.aborted) return Promise.resolve(false);
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", stop);
      resolve(true);
    }, ms);
    const stop = () => {
      clearTimeout(timer);
      resolve(false);
    };
    signal.addEventListener("abort", stop, { once: true });
  });
}
