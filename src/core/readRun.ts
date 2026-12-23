/**
 * @module readRun
 * What the model reads when a read of a run (`followingReads`) would fill the context: its result is not returned, and
 * the reads after it do not run. Model-facing text is English and never localized.
 */
import type { ToolCall } from "./tools";

/**
 * The error text that takes the place of the result of `call`, the reads after it, `skipped`, named so the model knows
 * which ones to write again.
 */
export function resultNotReturned(call: ToolCall, skipped: readonly ToolCall[]): string {
  const refusal = `${call.name}: the result was not returned because it would fill the context. Read a smaller range alone, in a reply with no other call.`;
  if (skipped.length === 0) return refusal;
  return `${refusal}\nThe calls after it did not run: ${skipped.map(describeRead).join(", ")}.`;
}

/** A read as the message names it: its tool, then the pattern or the path the model wrote. */
function describeRead({ name, args }: ToolCall): string {
  const target = args.pattern ?? args.path;
  return target === undefined ? name : `${name} ${target}`;
}
