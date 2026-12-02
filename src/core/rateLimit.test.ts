import { describe, expect, test } from "bun:test";
import { RATE_LIMIT_MAX_WAIT_MS, rateLimitWait, resetTime, sleep } from "./rateLimit";

const now = Date.parse("2026-12-02T10:24:00Z");

describe("resetTime", () => {
  test("reads Retry-After in seconds", () => {
    expect(resetTime("49", "", now)).toBe(now + 49_000);
    expect(resetTime(" 0 ", "", now)).toBe(now);
  });

  test("reads Retry-After as an HTTP date", () => {
    expect(resetTime("Wed, 02 Dec 2026 10:24:49 GMT", "", now)).toBe(Date.parse("2026-12-02T10:24:49Z"));
    expect(resetTime("Wednesday, 02-Dec-26 10:24:49 GMT", "", now)).toBe(Date.parse("2026-12-02T10:24:49Z"));
  });

  test("reads the body past a Retry-After that is neither whole seconds nor an HTTP date", () => {
    // [>]: `Date.parse` reads each of these as some date; none is a Retry-After value.
    for (const header of ["6.5", "2026-12-02", "12/02/2026", "6.5 GMT"]) {
      expect(resetTime(header, "Please try again in 60s.", now)).toBe(now + 60_000);
    }
  });

  test("reads the reset time a LiteLLM-style body names in UTC", () => {
    const body =
      "Rate limit exceeded for model_per_key: 9ff6:qwen-latest. Limit type: tokens. Current limit: 20000000, " +
      "Remaining: 0. Limit resets at: 2026-12-02 10:24:49 UTC";
    expect(resetTime(undefined, body, now)).toBe(Date.parse("2026-12-02T10:24:49Z"));
    expect(resetTime(undefined, "limit resets at 2026-12-02T10:24:49.5Z", now)).toBe(
      Date.parse("2026-12-02T10:24:49.5Z"),
    );
  });

  test("reads the delay an OpenAI-style body names", () => {
    expect(resetTime(undefined, "Rate limit reached. Please try again in 6.5s.", now)).toBe(now + 6_500);
    expect(resetTime(undefined, "Please try again in 120ms.", now)).toBe(now + 120);
  });

  test("prefers the header to the body", () => {
    expect(resetTime("3", "Please try again in 60s.", now)).toBe(now + 3_000);
  });

  test("reads nothing from a reset time without a zone, a header it cannot parse, or a body that says nothing", () => {
    expect(resetTime(undefined, "Limit resets at: 2026-12-02 10:24:49", now)).toBeUndefined();
    expect(resetTime("soon", "Rate limit exceeded", now)).toBeUndefined();
    expect(resetTime(undefined, "", now)).toBeUndefined();
  });
});

describe("rateLimitWait", () => {
  test("waits until the named reset, plus a second for clock skew", () => {
    expect(rateLimitWait(now + 49_000, now, 0, 0)).toBe(50_000);
  });

  test("waits the margin alone when the reset has passed", () => {
    expect(rateLimitWait(now - 5_000, now, 0, 0)).toBe(1_000);
  });

  test("doubles from 10 seconds when no reset is named", () => {
    expect([0, 1, 2, 3].map((attempt) => rateLimitWait(undefined, now, attempt, 0))).toEqual([
      10_000, 20_000, 40_000, 80_000,
    ]);
  });

  test("gives up when the waits added would pass 5 minutes", () => {
    expect(rateLimitWait(now + RATE_LIMIT_MAX_WAIT_MS, now, 0, 0)).toBeUndefined();
    expect(rateLimitWait(now + RATE_LIMIT_MAX_WAIT_MS - 1_000, now, 0, 0)).toBe(RATE_LIMIT_MAX_WAIT_MS);
    expect(rateLimitWait(undefined, now, 4, 150_000)).toBeUndefined();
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
