/**
 * @module rateLimit
 * The rate limit wait: how long a chat request answered by HTTP 429 waits before it is sent again, read from what the
 * provider says about its limit's reset, else a doubling backoff. Pure; the client sleeps and sends.
 */

/** HTTP status of a rate limit refusal (RFC 6585). */
export const RATE_LIMITED = 429;
/** Longest time one request waits on rate limits, all its waits added; a longer wait reports the 429 instead. */
export const RATE_LIMIT_MAX_WAIT_MS = 5 * 60_000;
/** First wait when the provider says nothing about the reset; doubled at each such wait that follows. */
const BACKOFF_MS = 10_000;
/** Added to a reset the provider names: its clock and this machine's may differ by a little. */
const MARGIN_MS = 1_000;

/** Month names of an HTTP date, January first. */
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
/** Day names of an HTTP date, Sunday first as `getUTCDay` counts. */
const DAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
const LONG_DAYS = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];
/** The three HTTP date forms (RFC 9110 5.6.7), each with the day names it takes; all UTC, names case-sensitive. */
const HTTP_DATES: [RegExp, string[]][] = [
  // IMF-fixdate: "Wed, 02 Dec 2026 10:24:49 GMT".
  [/^(?<weekday>\w+), (?<day>\d{2}) (?<month>\w+) (?<year>\d{4}) (?<time>\d{2}:\d{2}:\d{2}) GMT$/, DAYS],
  // Obsolete RFC 850: "Wednesday, 02-Dec-26 10:24:49 GMT".
  [/^(?<weekday>\w+), (?<day>\d{2})-(?<month>\w+)-(?<year>\d{2}) (?<time>\d{2}:\d{2}:\d{2}) GMT$/, LONG_DAYS],
  // Obsolete asctime: "Wed Dec  2 10:24:49 2026", a one-digit day after a space.
  [/^(?<weekday>\w+) (?<month>\w+) (?<day>\d{2}| \d) (?<time>\d{2}:\d{2}:\d{2}) (?<year>\d{4})$/, DAYS],
];
type HttpDateParts = Record<"weekday" | "day" | "month" | "year" | "time", string>;
/** Year, month (0 for January), day, hours, minutes, seconds, all UTC. */
type UtcParts = [number, number, number, number, number, number];

/** `parts` in epoch milliseconds, `undefined` when they name no real moment ("31 Feb", "25:00:00", month 13). */
function utcTime(parts: UtcParts): number | undefined {
  const date = new Date(Date.UTC(...parts));
  // [!]: `Date.UTC` rolls what does not exist into the next unit ("31 Feb" is 3 Mar) -> read each part back.
  const readBack = [
    date.getUTCFullYear(),
    date.getUTCMonth(),
    date.getUTCDate(),
    date.getUTCHours(),
    date.getUTCMinutes(),
    date.getUTCSeconds(),
  ];
  return readBack.every((part, index) => part === parts[index]) ? date.getTime() : undefined;
}

/**
 * An HTTP date in epoch milliseconds, `undefined` when `value` is none: another shape, an unknown name, or a date that
 * does not exist ("31 Feb", "25:00:00", a Monday that falls on a Wednesday). `now` places a two-digit year: the latest
 * year ending in those digits whose full date is at most 50 years after `now` (RFC 9110 5.6.7).
 */
function httpDate(value: string, now: number): number | undefined {
  for (const [shape, weekdays] of HTTP_DATES) {
    const parts = shape.exec(value)?.groups as HttpDateParts | undefined;
    if (!parts) continue;
    const [hours, minutes, seconds] = parts.time.split(":").map(Number) as [number, number, number];
    const written: UtcParts = [
      Number(parts.year),
      MONTHS.indexOf(parts.month),
      Number(parts.day),
      hours,
      minutes,
      seconds,
    ];
    if (parts.year.length === 2) {
      const latest = new Date(now);
      latest.setUTCFullYear(latest.getUTCFullYear() + 50);
      written[0] += latest.getUTCFullYear() - (latest.getUTCFullYear() % 100);
      if (Date.UTC(...written) > latest.getTime()) written[0] -= 100;
    }
    const time = utcTime(written);
    return time !== undefined && weekdays.indexOf(parts.weekday) === new Date(time).getUTCDay() ? time : undefined;
  }
  return undefined;
}

/**
 * When the provider says its limit resets, in epoch milliseconds, `undefined` when it says nothing readable. `now`:
 * when the response arrived, what a delay counts from. Read in order: the `Retry-After` header, seconds or an HTTP date
 * (RFC 9110 10.2.3) in any of its three forms, any other value being ignored; a reset time in the body with an explicit
 * UTC zone ("Limit resets at: 2026-12-02 10:24:49 UTC", as LiteLLM-style gateways word it), any date that does not
 * exist being ignored; a delay in the body ("Please try again in 6.5s", as OpenAI words it).
 */
export function resetTime(retryAfter: string | undefined, body: string, now: number): number | undefined {
  const header = retryAfter?.trim() ?? "";
  if (/^\d+$/.test(header)) return now + Number(header) * 1000;
  const date = httpDate(header, now);
  if (date !== undefined) return date;
  const stamp = /resets? at:?\s*(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2}):(\d{2})(\.\d+)?\s*(?:UTC|Z)\b/i.exec(body);
  if (stamp) {
    const [year, month, day, hours, minutes, seconds] = stamp.slice(1, 7).map(Number) as UtcParts;
    const time = utcTime([year, month - 1, day, hours, minutes, seconds]);
    if (time !== undefined) return time + Math.round(Number(stamp[7] ?? 0) * 1000);
  }
  const delay = /try again in\s*(\d+(?:\.\d+)?)\s*(ms|s)\b/i.exec(body);
  if (delay) return now + Number(delay[1]) * (delay[2]!.toLowerCase() === "ms" ? 1 : 1000);
  return undefined;
}

/**
 * How long to wait before sending again after a 429 to one request: until the named reset plus a margin, at least the
 * margin, else the backoff after the `backoffs` waits the request has already taken without a named reset. `undefined` when the wait would
 * bring the request's waits, `waited` before it, over `RATE_LIMIT_MAX_WAIT_MS`: the limit lasts longer than is worth
 * holding the reply for, so the 429 is reported.
 */
export function rateLimitWait(
  reset: number | undefined,
  now: number,
  backoffs: number,
  waited: number,
): number | undefined {
  const wait = reset === undefined ? BACKOFF_MS * 2 ** backoffs : Math.max(reset - now, 0) + MARGIN_MS;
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
