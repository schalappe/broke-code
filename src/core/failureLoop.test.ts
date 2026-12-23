import { describe, expect, test } from "bun:test";
import {
  FailureLoopTracker,
  MAX_REPEATED_ERRORS,
  MAX_REPEATED_READS,
  REPEATED_ERROR_NUDGE_AT,
  REPEATED_READ_NUDGE_AT,
  type TrackedStep,
} from "./failureLoop";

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

  const step = (
    name: string,
    args: Record<string, string>,
    status: TrackedStep["status"] = "ok",
    text = `${name} ${status}`,
  ): TrackedStep => ({ name, args, status, text });
  const failedEdit = (old: string) => step("edit_file", { path: "a.ts", old }, "error", "old not found");
  /** The actions of `steps` recorded in order by one tracker. */
  const actions = (...steps: TrackedStep[]) => {
    const tracker = new FailureLoopTracker();
    return steps.map((each) => tracker.record(each));
  };

  test("an ok read between two failures of the same call keeps the streak", () => {
    for (const read of [
      step("read_file", { path: "a.ts" }),
      step("list_files", { path: "." }),
      step("search", { pattern: "x" }),
    ]) {
      expect(actions(failedEdit("x"), read, failedEdit("x"), read, read, failedEdit("x"))).toEqual([
        "none",
        "none",
        "nudge",
        "none",
        "none",
        "halt",
      ]);
    }
  });

  test("after an ok read, other arguments are a new attempt even with the same error text", () => {
    const read = step("read_file", { path: "a.ts" });
    expect(actions(failedEdit("x"), read, failedEdit("y"), read, failedEdit("z"))).toEqual(Array(5).fill("none"));
    // [>]: The new attempt starts a streak of its own, on which the looser match applies again.
    expect(actions(failedEdit("x"), read, failedEdit("y"), failedEdit("z"), failedEdit("w"))).toEqual([
      "none",
      "none",
      "none",
      "nudge",
      "halt",
    ]);
  });

  test("an ok step of any other tool resets the failure streak, a read beside it or not", () => {
    const read = step("read_file", { path: "a.ts" });
    for (const name of ["write_file", "edit_file", "run_command", "load_skill", "ask_user", "run_script"]) {
      const other = step(name, { path: "b.ts" });
      expect(actions(failedEdit("x"), failedEdit("x"), read, other, read, failedEdit("x"))).toEqual([
        "none",
        "nudge",
        "none",
        "none",
        "none",
        "none",
      ]);
    }
  });

  test("notes the third and halts on the fifth identical read in a row", () => {
    expect(REPEATED_READ_NUDGE_AT).toBe(3);
    expect(MAX_REPEATED_READS).toBe(5);
    for (const name of ["read_file", "list_files", "search"]) {
      const read = step(name, { path: "a.ts" });
      expect(actions(read, read, read, read, read)).toEqual(["none", "none", "nudgeRead", "none", "haltRead"]);
    }
  });

  test("a read with other arguments, another result, or another tool starts a new count", () => {
    const read = step("read_file", { path: "a.ts" });
    for (const other of [
      step("read_file", { path: "a.ts", start_line: "2" }),
      step("read_file", { path: "a.ts" }, "ok", "changed"),
      step("read_file", { path: "a.ts" }, "ok", `${read.text}  `),
      step("list_files", { path: "a.ts" }, "ok", read.text),
    ]) {
      expect(actions(read, read, other, read, read, read)).toEqual([
        "none",
        "none",
        "none",
        "none",
        "none",
        "nudgeRead",
      ]);
    }
  });

  test("forgetReads starts the count of reads again and keeps the failure streak", () => {
    const tracker = new FailureLoopTracker();
    const read = step("read_file", { path: "a.ts" });
    tracker.record(failedEdit("x"));
    for (let n = 0; n < 4; n++) tracker.record(read);
    tracker.forgetReads();
    expect(tracker.record(read)).toBe("none");
    expect(tracker.record(failedEdit("x"))).toBe("nudge");
  });

  test("any step between two identical reads starts a new count", () => {
    const read = step("read_file", { path: "a.ts" });
    for (const between of [
      step("run_command", { command: "ls" }),
      failedEdit("x"),
      step("unknown", {}, "malformed", "bad call"),
    ]) {
      expect(actions(read, read, between, read, read)).toEqual(Array(5).fill("none"));
    }
  });

  test("an ok command repeated never counts: polling is legitimate", () => {
    const poll = step("run_command", { command: "gh pr checks" }, "ok", "pending");
    expect(actions(...Array<TrackedStep>(10).fill(poll))).toEqual(Array(10).fill("none"));
  });
});
