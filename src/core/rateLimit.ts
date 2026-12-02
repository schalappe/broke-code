/**
 * @module rateLimit
 * The rate limit wait: how long a chat request answered by HTTP 429 waits before it is sent again, read from what the
 * provider says about its limit's reset (its `Retry-After` header, else its error message), else a doubling backoff.
 * Pure; the client sleeps and sends.
 */

/** HTTP status of a rate limit refusal (RFC 6585). */
export const RATE_LIMITED = 429;
/** Longest time one request is held on rate limits: never sent again later than this after its first 429. */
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
 * When a `Retry-After` header (RFC 9110 10.2.3) says the limit resets, in epoch milliseconds: whole seconds counted
 * from `now`, when the headers arrived, or an HTTP date in any of its three forms; `undefined` for any other value.
 */
export function retryAfterReset(header: string | undefined, now: number): number | undefined {
  const value = header?.trim() ?? "";
  return /^\d+$/.test(value) ? now + Number(value) * 1000 : httpDate(value, now);
}

/**
 * Milliseconds in each unit of a Go duration, the form OpenAI writes its delays in ("1m0s", "1h2m3.5s", "850ms"); `us`
 * stands for both micro spellings, the micro sign Go writes (µ, U+00B5) and the Greek letter mu (μ, U+03BC).
 */
const DURATION_UNITS = new Map([
  ["h", 3_600_000],
  ["m", 60_000],
  ["s", 1_000],
  ["ms", 1],
  ["us", 1e-3],
  ["ns", 1e-6],
]);
/** One amount and its unit; `ms` before `m`, so "850ms" is not 850 minutes and an "s". */
const DURATION_PART = /(\d+(?:\.\d+)?)\s*(ms|us|µs|μs|ns|h|m|s)/gi;
/**
 * "try again in" and a whole duration, one part or several ("1h2m3.5s"), where the sentence goes on or ends: closing
 * punctuation if any ("6.5s.", "1m0s,"), then the end or a space and no number. So "1m.5s", "1m-30s", "1m 30 seconds",
 * or "1 minute" read as nothing rather than as one minute; group 1 holds the duration. Go's other forms ("0", ".5s",
 * "+6.5s") read as nothing too: no provider is known to write them, and a 429 with no reset backs off.
 */
const DELAY = new RegExp(
  `try again in\\s*((?:${DURATION_PART.source})+)(?=[.,;:!?)\\]"']*(?:$|\\s+(?![\\d.+-])))`,
  "i",
);

/**
 * When an error message says the limit resets, in epoch milliseconds, `undefined` when it says nothing readable. Read
 * in order: a reset time with an explicit UTC zone and no offset after it ("Limit resets at: 2026-12-02 10:24:49 UTC",
 * as LiteLLM-style gateways word it), any date that does not exist being ignored; a delay counted from `now`, when the
 * response arrived ("Please try again in 6.5s" or "in 1m0s", as OpenAI words it).
 */
export function bodyReset(message: string, now: number): number | undefined {
  // [!]: The zone must end there: "UTC+02:00" is another zone, and reading it as UTC would misplace the reset.
  const stamp =
    /resets? at:?\s*(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2}):(\d{2})(\.\d+)?\s*(?:UTC|Z)(?!\w|\s*[+-]\d)/i.exec(
      message,
    );
  if (stamp) {
    const [year, month, day, hours, minutes, seconds] = stamp.slice(1, 7).map(Number) as UtcParts;
    const time = utcTime([year, month - 1, day, hours, minutes, seconds]);
    if (time !== undefined) return time + Math.round(Number(stamp[7] ?? 0) * 1000);
  }
  const delay = DELAY.exec(message);
  if (!delay) return undefined;
  let ms = 0;
  for (const [, amount, unit] of delay[1]!.matchAll(DURATION_PART)) {
    // [!]: The case-insensitive match also takes "Μs" (capital mu) -> lower case, then one spelling per unit.
    ms += Number(amount) * (DURATION_UNITS.get(unit!.toLowerCase().replace(/[µμ]/, "u")) ?? Number.NaN);
  }
  return Number.isFinite(ms) ? now + Math.round(ms) : undefined;
}

/**
 * How long to wait before sending again after a 429 to one request: until the named reset plus a margin, at least the
 * margin, else the backoff after the `backoffs` waits the request has already taken without a named reset; `reset` and
 * `now` in epoch milliseconds. `undefined` when the wait is longer than `left`, the milliseconds left until the
 * request's deadline, 5 minutes after its first 429, or when the wait is not a number (a reset no clock can reach): the
 * limit lasts longer than is worth holding the reply for, so the 429 is reported. A wait that would end past the
 * deadline is thus never started; the client checks the deadline once more as the resend leaves, since a timer may
 * fire late.
 */
export function rateLimitWait(
  reset: number | undefined,
  now: number,
  backoffs: number,
  left: number,
): number | undefined {
  const wait = reset === undefined ? BACKOFF_MS * 2 ** backoffs : Math.max(reset - now, 0) + MARGIN_MS;
  // [!]: Written as what must hold, so a NaN wait fails it instead of slipping past a "too long" comparison.
  return Number.isFinite(wait) && wait <= left ? wait : undefined;
}

/**
 * How long a 429 body without a usable `Retry-After` may be read for its reset: the `left` milliseconds until the
 * request's deadline. `undefined` once no reset could still allow a resend, since even the margin alone would end past
 * the deadline; the body is then read only to report the 429, as any error's. Inclusive, as `rateLimitWait` is: a
 * resend at the deadline itself is allowed.
 */
export function hintReadTime(left: number): number | undefined {
  return left >= MARGIN_MS ? left : undefined;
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
