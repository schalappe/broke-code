import { describe, expect, test } from "bun:test";
import { bodyReset, hintReadTime, RATE_LIMIT_MAX_WAIT_MS, rateLimitWait, retryAfterReset, sleep } from "./rateLimit";

const now = Date.parse("2026-12-02T10:24:00Z");

describe("retryAfterReset", () => {
  test("reads whole seconds", () => {
    expect(retryAfterReset("49", now)).toBe(now + 49_000);
    expect(retryAfterReset(" 0 ", now)).toBe(now);
  });

  test("reads an HTTP date in each of its three forms, in UTC", () => {
    const reset = Date.parse("2026-12-02T10:24:49Z");
    expect(retryAfterReset("Wed, 02 Dec 2026 10:24:49 GMT", now)).toBe(reset);
    expect(retryAfterReset("Wednesday, 02-Dec-26 10:24:49 GMT", now)).toBe(reset);
    expect(retryAfterReset("Wed Dec  2 10:24:49 2026", now)).toBe(reset);
    expect(retryAfterReset("Sat Dec 12 10:24:49 2026", now)).toBe(Date.parse("2026-12-12T10:24:49Z"));
  });

  test("reads a two-digit year as the latest whose date is at most 50 years away, else the century before", () => {
    expect(retryAfterReset("Wednesday, 02-Dec-76 10:24:00 GMT", now)).toBe(Date.parse("2076-12-02T10:24:00Z"));
    expect(retryAfterReset("Thursday, 02-Dec-76 10:24:01 GMT", now)).toBe(Date.parse("1976-12-02T10:24:01Z"));
    expect(retryAfterReset("Friday, 02-Dec-77 10:24:49 GMT", now)).toBe(Date.parse("1977-12-02T10:24:49Z"));
  });

  test("reads a two-digit year into the next century when the reset crosses it", () => {
    const lastSeconds = Date.parse("2099-12-31T23:59:30Z");
    expect(retryAfterReset("Friday, 01-Jan-00 00:00:00 GMT", lastSeconds)).toBe(lastSeconds + 30_000);
  });

  test("reads nothing from a value shaped as an HTTP date that is not one", () => {
    for (const header of [
      "Bogus, 02-Dec-2026 10:24:49 GMT",
      "Bogus, 02 Dec 2026 10:24:49 GMT",
      "Wed, 31 Feb 2027 10:24:49 GMT",
      "Wed, 00 Dec 2026 10:24:49 GMT",
      "Wed, 02 Dec 2026 24:00:00 GMT",
      "Wed, 02 Dec 2026 10:60:49 GMT",
      "Mon, 02 Dec 2026 10:24:49 GMT",
      "Wed, 02 Foo 2026 10:24:49 GMT",
      "wed, 02 dec 2026 10:24:49 GMT",
      "Wed, 02 Dec 2026 10:24:49 UTC",
      "Wed, 02-Dec-26 10:24:49 GMT",
      "Wed Dec 2 10:24:49 2026",
      "Wed Dec 32 10:24:49 2026",
    ]) {
      expect(retryAfterReset(header, now)).toBeUndefined();
    }
  });

  test("reads nothing from a value that is neither whole seconds nor an HTTP date, or no value", () => {
    // [>]: `Date.parse` reads each of these as some date; none is a Retry-After value.
    for (const header of ["6.5", "2026-12-02", "12/02/2026", "6.5 GMT", "soon", "", undefined]) {
      expect(retryAfterReset(header, now)).toBeUndefined();
    }
  });
});

describe("bodyReset", () => {
  test("reads the reset time a LiteLLM-style message names in UTC", () => {
    const message =
      "Rate limit exceeded for model_per_key: 9ff6:qwen-latest. Limit type: tokens. Current limit: 20000000, " +
      "Remaining: 0. Limit resets at: 2026-12-02 10:24:49 UTC";
    expect(bodyReset(message, now)).toBe(Date.parse("2026-12-02T10:24:49Z"));
    expect(bodyReset("limit resets at 2026-12-02T10:24:49.5Z", now)).toBe(Date.parse("2026-12-02T10:24:49.5Z"));
  });

  test("reads the delay past a reset time that does not exist", () => {
    for (const stamp of ["2026-02-31 10:24:49", "2026-13-01 10:24:49", "2026-12-02 24:00:00", "2026-12-02 10:60:00"]) {
      expect(bodyReset(`Limit resets at: ${stamp} UTC. Please try again in 6.5s.`, now)).toBe(now + 6_500);
    }
  });

  test("reads the delay past a reset time with a UTC offset, another zone", () => {
    for (const zone of ["UTC+02:00", "UTC -05", "Z+0200"]) {
      expect(bodyReset(`Limit resets at: 2026-12-02 10:24:49 ${zone}. Please try again in 6.5s.`, now)).toBe(
        now + 6_500,
      );
    }
  });

  test("reads the delay an OpenAI-style message names, in any Go duration", () => {
    expect(bodyReset("Rate limit reached. Please try again in 6.5s.", now)).toBe(now + 6_500);
    expect(bodyReset("Please try again in 120ms.", now)).toBe(now + 120);
    expect(bodyReset("Please try again in 1m0s.", now)).toBe(now + 60_000);
    expect(bodyReset("Please try again in 1h2m3.5s.", now)).toBe(now + 3_723_500);
    expect(bodyReset("Please try again in 850µs.", now)).toBe(now + 1);
  });

  test("reads a delay in microseconds whichever mu it is written with", () => {
    // [>]: The micro sign (U+00B5), the Greek letter (U+03BC), and its capital (U+039C), matched case-insensitively.
    for (const micro of ["\u00b5", "\u03bc", "\u039c"]) {
      expect(bodyReset(`Please try again in 1m850${micro}s.`, now)).toBe(now + 60_001);
    }
  });

  test("reads nothing from a duration outside the hours-to-nanoseconds sequence, or with more after it", () => {
    for (const delay of ["0", ".5s", "+6.5s", "1m.5s", "1.s", "1m5", "1 minute", "1sx", `${"9".repeat(400)}h`]) {
      expect(bodyReset(`Please try again in ${delay}.`, now)).toBeUndefined();
    }
    for (const delay of ["1m-30s", "1m 30 seconds", "1m 30s", "1m +30s", "1m. 5s"]) {
      expect(bodyReset(`Please try again in ${delay}.`, now)).toBeUndefined();
    }
  });

  test("reads a delay that ends its sentence or clause, whatever closes it", () => {
    for (const [message, ms] of [
      ["Please try again in 6.5s.", 6_500],
      ["Please try again in 1m0s, or upgrade.", 60_000],
      ["Please try again in 1m0s; see the docs.", 60_000],
      ["(Please try again in 20ms).", 20],
      ["Please try again in 6.5s. Visit https://example.com", 6_500],
      ["Please try again in 2s\nRequest id: 4", 2_000],
      ["Please try again in 2s", 2_000],
    ] as const) {
      expect(bodyReset(message, now)).toBe(now + ms);
    }
  });

  test("reads nothing from a reset time without a zone, a delay in words, or a message that says nothing", () => {
    expect(bodyReset("Limit resets at: 2026-12-02 10:24:49", now)).toBeUndefined();
    expect(bodyReset("Please try again in 1 minute.", now)).toBeUndefined();
    expect(bodyReset("Rate limit exceeded", now)).toBeUndefined();
    expect(bodyReset("", now)).toBeUndefined();
  });
});

describe("rateLimitWait", () => {
  const left = RATE_LIMIT_MAX_WAIT_MS;

  test("waits until the named reset, plus a second for clock skew", () => {
    expect(rateLimitWait(now + 49_000, now, 0, left)).toBe(50_000);
  });

  test("waits the margin alone when the reset has passed", () => {
    expect(rateLimitWait(now - 5_000, now, 0, left)).toBe(1_000);
  });

  test("doubles from 10 seconds when no reset is named", () => {
    expect([0, 1, 2, 3].map((backoffs) => rateLimitWait(undefined, now, backoffs, left))).toEqual([
      10_000, 20_000, 40_000, 80_000,
    ]);
  });

  test("gives up when the resend would come after the deadline", () => {
    expect(rateLimitWait(now + RATE_LIMIT_MAX_WAIT_MS, now, 0, left)).toBeUndefined();
    expect(rateLimitWait(now + RATE_LIMIT_MAX_WAIT_MS - 1_000, now, 0, left)).toBe(RATE_LIMIT_MAX_WAIT_MS);
    expect(rateLimitWait(undefined, now, 4, 150_000)).toBeUndefined();
    expect(rateLimitWait(undefined, now, 0, 9_999)).toBeUndefined();
  });

  test("gives up on a reset that is not a number", () => {
    for (const reset of [Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(rateLimitWait(reset, now, 0, left)).toBeUndefined();
    }
  });
});

describe("hintReadTime", () => {
  test("reads until the deadline while a reset could still allow a resend", () => {
    expect(hintReadTime(30_000)).toBe(30_000);
    expect(hintReadTime(1_001)).toBe(1_001);
    expect(hintReadTime(1_000)).toBe(1_000);
  });

  test("reads for no reset once even the margin would end past the deadline", () => {
    for (const left of [999, 0, -5_000]) expect(hintReadTime(left)).toBeUndefined();
  });
});

describe("sleep", () => {
  test("resolves true once the time has passed", async () => {
    expect(await sleep(1, new AbortController().signal)).toBe(true);
  });

  test("resolves false at once on abort", async () => {
    const stop = new AbortController();
    const waiting = sleep(60_000, stop.signal);
    stop.abort();
    expect(await waiting).toBe(false);
    stop.abort();
    expect(await sleep(60_000, stop.signal)).toBe(false);
  });
});
