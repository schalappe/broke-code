/**
 * @module failureLoop
 * Deterministic failure-loop detector for an agent turn. Tracks consecutive `error` tool steps for the same tool
 * repeating either the same error text or the same arguments: nudges the model on the second consecutive failure and
 * halts the turn on the third. Any `ok` or `malformed` step resets the streak. No `node:` or `vscode` imports.
 */
import type { ToolStepStatus } from "./protocol";

/** Consecutive matching `error` tool steps that halt an agent turn with `repeatedErrors`. */
export const MAX_REPEATED_ERRORS = 3;

/** Consecutive matching `error` tool steps that append a redirect note to the step's result. */
export const REPEATED_ERROR_NUDGE_AT = 2;

/** Appended to a tool step's error text on the second consecutive matching failure, when the turn is not halting. */
export const REPEATED_ERROR_NUDGE =
  "This call failed the same way twice in a row. Change your approach, inspect the state first, or answer the user with what is blocking you; one more identical failure will stop the turn.";

/** Action the turn loop takes after recording a tool step. */
export type FailureLoopAction = "none" | "nudge" | "halt";

/** Minimal shape of a tool step needed by the detector. */
export type TrackedStep = {
  name: string;
  args: Record<string, string>;
  status: ToolStepStatus;
  text: string;
};

type FailureSignature = {
  name: string;
  argsKey: string;
  errorText: string;
};

function canonicalArgs(args: Record<string, string>): string {
  const keys = Object.keys(args).sort();
  return JSON.stringify(keys.map((key) => [key, args[key]]));
}

function signatureOf(step: TrackedStep): FailureSignature {
  return {
    name: step.name,
    argsKey: canonicalArgs(step.args),
    errorText: step.text.trim(),
  };
}

function sameFailure(a: FailureSignature, b: FailureSignature): boolean {
  if (a.name !== b.name) return false;
  if (a.errorText !== "" && a.errorText === b.errorText) return true;
  return a.argsKey === b.argsKey;
}

/** Per-turn state for consecutive repeated tool errors. */
export class FailureLoopTracker {
  private last: FailureSignature | undefined;
  private streak = 0;

  /** Record one completed tool step (using its raw text before any nudge is appended) and return the action to take. */
  record(step: TrackedStep): FailureLoopAction {
    if (step.status !== "error") {
      this.last = undefined;
      this.streak = 0;
      return "none";
    }
    const sig = signatureOf(step);
    if (this.last !== undefined && sameFailure(this.last, sig)) {
      this.streak += 1;
    } else {
      this.streak = 1;
    }
    this.last = sig;
    if (this.streak >= MAX_REPEATED_ERRORS) return "halt";
    if (this.streak >= REPEATED_ERROR_NUDGE_AT) return "nudge";
    return "none";
  }
}
