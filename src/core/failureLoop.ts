/**
 * @module failureLoop
 * Deterministic loop detector for an agent turn. Tracks `error` tool steps for the same tool repeating either the same
 * error text or the same arguments: nudges the model on the second matching failure and halts the turn on the third. An
 * `ok` read between two failures changes nothing, so it keeps the streak of a call repeated with the same arguments;
 * any other `ok` step, or a `malformed` one, resets it. Also tracks the same `ok` read repeated in a row with the same
 * result: a note on the third, a halt on the fifth. No `vscode` import.
 */
import type { ToolStepStatus } from "./protocol";
import { READ_TOOLS } from "./tools";

/** Matching `error` tool steps that halt an agent turn with `repeatedErrors`. */
export const MAX_REPEATED_ERRORS = 3;

/** Matching `error` tool steps that append a redirect note to the step's result. */
export const REPEATED_ERROR_NUDGE_AT = 2;

/** Identical `ok` reads in a row that halt an agent turn with `repeatedReads`. */
export const MAX_REPEATED_READS = 5;

/** Identical `ok` reads in a row that append `REPEATED_READ_NUDGE` to the step's result. */
export const REPEATED_READ_NUDGE_AT = 3;

/** Appended to a tool step's error text on the second matching failure, when the turn is not halting. */
export const REPEATED_ERROR_NUDGE =
  "This call failed the same way twice. Change your approach, inspect the state first, or answer the user with what is blocking you; one more identical failure will stop the turn.";

/** Appended to a read's result on the third identical read in a row, when the turn is not halting. */
export const REPEATED_READ_NUDGE =
  "This call gave the same result three times in a row, and repeating it will not change that. Use this result, make a different call, or answer the user; if you keep repeating it, the turn will stop.";

/**
 * Action the turn loop takes after recording a tool step. `nudge` and `halt`: a repeated failure. `nudgeRead` and
 * `haltRead`: a repeated read.
 */
export type FailureLoopAction = "none" | "nudge" | "halt" | "nudgeRead" | "haltRead";

/** Minimal shape of a tool step needed by the detector. */
export type TrackedStep = {
  name: string;
  args: Record<string, string>;
  status: ToolStepStatus;
  text: string;
};

type StepSignature = {
  name: string;
  argsKey: string;
  /** An error's text trimmed; an `ok` result as it is, since any difference in it is news to the model. */
  text: string;
};

function canonicalArgs(args: Record<string, string>): string {
  const keys = Object.keys(args).sort();
  return JSON.stringify(keys.map((key) => [key, args[key]]));
}

function signatureOf(step: TrackedStep): StepSignature {
  return {
    name: step.name,
    argsKey: canonicalArgs(step.args),
    text: step.status === "error" ? step.text.trim() : step.text,
  };
}

function sameCall(a: StepSignature, b: StepSignature): boolean {
  return a.name === b.name && a.argsKey === b.argsKey;
}

function sameFailure(a: StepSignature, b: StepSignature): boolean {
  return sameCall(a, b) || (a.name === b.name && a.text !== "" && a.text === b.text);
}

/** Per-turn state for repeated tool errors and repeated reads. */
export class FailureLoopTracker {
  private last: StepSignature | undefined;
  private streak = 0;
  /** An `ok` read came after `last`. */
  private readSince = false;
  private lastRead: StepSignature | undefined;
  private readStreak = 0;

  /** Record one completed tool step (using its raw text before any nudge is appended) and return the action to take. */
  record(step: TrackedStep): FailureLoopAction {
    if (step.status === "ok" && READ_TOOLS.some((tool) => tool.name === step.name)) return this.recordRead(step);
    // [>]: Only reads with nothing between count: an older result may have been left out of the request
    // (`KEPT_RECENT_STEPS`), so reading it again later is legitimate.
    this.forgetReads();
    if (step.status !== "error") {
      this.last = undefined;
      this.streak = 0;
      return "none";
    }
    const sig = signatureOf(step);
    // [>]: After a read, other arguments are a new attempt made from what was read, even if it fails the same way.
    const matches = this.readSince ? sameCall : sameFailure;
    this.streak = this.last !== undefined && matches(this.last, sig) ? this.streak + 1 : 1;
    this.last = sig;
    this.readSince = false;
    if (this.streak >= MAX_REPEATED_ERRORS) return "halt";
    if (this.streak >= REPEATED_ERROR_NUDGE_AT) return "nudge";
    return "none";
  }

  /**
   * Start the count of repeated reads again. For `record`, and for an automatic summary: the summary takes the place of
   * the results read so far, so reading the same thing again after it is legitimate.
   */
  forgetReads(): void {
    this.lastRead = undefined;
    this.readStreak = 0;
  }

  private recordRead(step: TrackedStep): FailureLoopAction {
    this.readSince = true;
    const sig = signatureOf(step);
    const repeated = this.lastRead !== undefined && sameCall(this.lastRead, sig) && this.lastRead.text === sig.text;
    this.readStreak = repeated ? this.readStreak + 1 : 1;
    this.lastRead = sig;
    if (this.readStreak >= MAX_REPEATED_READS) return "haltRead";
    if (this.readStreak === REPEATED_READ_NUDGE_AT) return "nudgeRead";
    return "none";
  }
}
