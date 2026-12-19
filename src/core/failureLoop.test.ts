import { describe, expect, test } from "bun:test";
import { FailureLoopTracker, MAX_REPEATED_ERRORS, REPEATED_ERROR_NUDGE_AT } from "./failureLoop";

describe("FailureLoopTracker", () => {
  test("nudges on the second and halts on the third identical failing call", () => {
    const tracker = new FailureLoopTracker();
    const step = {
      name: "read_file",
      args: { path: "missing.ts" },
      status: "error" as const,
      text: "read_file: missing.ts: not found",
    };

    expect(REPEATED_ERROR_NUDGE_AT).toBe(2);
    expect(MAX_REPEATED_ERRORS).toBe(3);
    expect(tracker.record(step)).toBe("none");
    expect(tracker.record(step)).toBe("nudge");
    expect(tracker.record(step)).toBe("halt");
  });

  test("matches same tool with same error text even when arguments differ", () => {
    const tracker = new FailureLoopTracker();
    expect(
      tracker.record({
        name: "edit_file",
        args: { path: "a.ts", old_text: "foo", new_text: "bar" },
        status: "error",
        text: "edit_file: a.ts: old_text not found.",
      }),
    ).toBe("none");
    expect(
      tracker.record({
        name: "edit_file",
        args: { path: "a.ts", old_text: "foo", new_text: "baz" },
        status: "error",
        text: "edit_file: a.ts: old_text not found.",
      }),
    ).toBe("nudge");
    expect(
      tracker.record({
        name: "edit_file",
        args: { path: "a.ts", old_text: "foo", new_text: "qux" },
        status: "error",
        text: "edit_file: a.ts: old_text not found.",
      }),
    ).toBe("halt");
  });

  test("matches same tool with same arguments even when error text varies", () => {
    const tracker = new FailureLoopTracker();
    expect(
      tracker.record({
        name: "run_command",
        args: { command: "bun test", cwd: "." },
        status: "error",
        text: "exit 1 (12ms)",
      }),
    ).toBe("none");
    expect(
      tracker.record({
        name: "run_command",
        args: { cwd: ".", command: "bun test" },
        status: "error",
        text: "exit 1 (19ms)",
      }),
    ).toBe("nudge");
    expect(
      tracker.record({
        name: "run_command",
        args: { command: "bun test", cwd: "." },
        status: "error",
        text: "exit 1 (15ms)",
      }),
    ).toBe("halt");
  });

  test("does not trigger on different failing calls of the same tool", () => {
    const tracker = new FailureLoopTracker();
    expect(
      tracker.record({
        name: "read_file",
        args: { path: "a.ts" },
        status: "error",
        text: "read_file: a.ts: not found",
      }),
    ).toBe("none");
    expect(
      tracker.record({
        name: "read_file",
        args: { path: "b.ts" },
        status: "error",
        text: "read_file: b.ts: not found",
      }),
    ).toBe("none");
    expect(
      tracker.record({
        name: "read_file",
        args: { path: "c.ts" },
        status: "error",
        text: "read_file: c.ts: not found",
      }),
    ).toBe("none");
  });

  test("resets the streak on an ok step or a malformed step", () => {
    const tracker = new FailureLoopTracker();
    const fail = {
      name: "run_command",
      args: { command: "bun test" },
      status: "error" as const,
      text: "failed",
    };

    expect(tracker.record(fail)).toBe("none");
    expect(tracker.record(fail)).toBe("nudge");
    expect(tracker.record({ name: "edit_file", args: { path: "a.ts" }, status: "ok", text: "edited" })).toBe("none");
    expect(tracker.record(fail)).toBe("none");
    expect(tracker.record(fail)).toBe("nudge");
    expect(tracker.record({ name: "unknown", args: {}, status: "malformed", text: "bad call" })).toBe("none");
    expect(tracker.record(fail)).toBe("none");
  });

  test("does not match different tools even when both have empty args and identical error text", () => {
    const tracker = new FailureLoopTracker();
    expect(tracker.record({ name: "write_file", args: {}, status: "error", text: "blocked" })).toBe("none");
    expect(tracker.record({ name: "edit_file", args: {}, status: "error", text: "blocked" })).toBe("none");
    expect(tracker.record({ name: "run_command", args: {}, status: "error", text: "blocked" })).toBe("none");
  });
});
