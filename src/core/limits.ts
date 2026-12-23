/**
 * @module limits
 * Turn limits from the user settings (`brokeCode.maxToolSteps`, `brokeCode.contextSizes`, `brokeCode.autoCompact`), the command timeout
 * (`brokeCode.commandTimeoutSeconds`), and the context budget: the estimate of a request's size in tokens and the
 * context-full threshold. No `node:` or `vscode` import.
 */
import type { InspectedSetting } from "./approval";

/**
 * The limits an agent turn runs under: its tool step limit, the context size of each model in the table, and whether a
 * request that would fill the context is first compacted (`autoCompact`) instead of halting the turn.
 */
export type TurnLimits = { maxToolSteps: number; contextSizes: ReadonlyMap<string, number>; autoCompact: boolean };

/** A model's context size in tokens; `known` is false when the model is absent from the table and 32,768 is used. */
export type ContextSize = { size: number; known: boolean };

/**
 * Tool steps per agent turn while `brokeCode.maxToolSteps` is unset or invalid: calls, each call a script makes
 * included, and malformed calls alike (`StepCount`).
 */
export const DEFAULT_MAX_TOOL_STEPS = 50;

/**
 * The tool steps of one agent turn against the limit it started with, the one count of the turn: every tool call is
 * one step, whoever makes it (a reply's call, Plan's refused call, or malformed call; a `run_script` call; each call
 * its script makes). `take` counts one step and returns true, or, once the count has reached `limit`, counts nothing
 * and returns false. A reply's call takes its step before it runs, so a script's calls count after the script's own,
 * against what is left; a later read of a run takes its own once it has run, only when it leaves a step; the script
 * host takes a step for each call it admits, before the call queues, and refuses the call when none is left. The turn halts on `stepLimit` once the count is `reached`, after the step that reached it.
 * Every per-turn bound of a script's calls (their steps, the files the undo record keeps) is this limit.
 */
export class StepCount {
  private used = 0;

  constructor(readonly limit: number) {}

  take(): boolean {
    if (this.reached) return false;
    this.used += 1;
    return true;
  }

  get reached(): boolean {
    return this.used >= this.limit;
  }
}
/** Context size of a model absent from `brokeCode.contextSizes`. */
export const DEFAULT_CONTEXT_SIZE = 32_768;

/**
 * Parse the raw setting values. Never throws. A step limit that is not an integer of at least 1 gives 50; a table that
 * is not a plain object is empty, and each entry that is not a positive integer is left out (VS Code already flags a
 * schema mismatch in settings.json). Automatic compaction is on only for `true`; a source that passes no `autoCompact`
 * (the eval bench) never compacts.
 */
export function parseLimits(raw: { maxToolSteps: unknown; contextSizes: unknown; autoCompact?: unknown }): TurnLimits {
  const steps = raw.maxToolSteps;
  const maxToolSteps = isPositiveInteger(steps) ? steps : DEFAULT_MAX_TOOL_STEPS;
  const contextSizes = new Map<string, number>();
  const table = raw.contextSizes;
  if (isPlainObject(table)) {
    for (const [model, size] of Object.entries(table)) {
      if (isPositiveInteger(size)) contextSizes.set(model, size);
    }
  }
  return { maxToolSteps, contextSizes, autoCompact: raw.autoCompact === true };
}

/** The settings `userLimits` reads, by their name under `brokeCode`. */
export type LimitSetting = "maxToolSteps" | "contextSizes" | "autoCompact";

/**
 * The turn limits from what `inspect` gives for each setting. [!]: User settings only, like the providers: the
 * manifest's `application` scope already makes VS Code ignore a workspace value; reading `globalValue` keeps that
 * explicit here, so a repository can neither raise the limits nor turn automatic compaction on.
 */
export function userLimits(inspect: (name: LimitSetting) => InspectedSetting | undefined): TurnLimits {
  return parseLimits({
    maxToolSteps: inspect("maxToolSteps")?.globalValue,
    contextSizes: inspect("contextSizes")?.globalValue,
    autoCompact: inspect("autoCompact")?.globalValue,
  });
}

/** Seconds a command runs before it is stopped, while `brokeCode.commandTimeoutSeconds` is unset or invalid. */
export const DEFAULT_COMMAND_TIMEOUT_SECONDS = 120;
/** The longest timeout in seconds: a Node timer fires at once past 2^31 - 1 milliseconds, about 24.8 days. */
const MAX_COMMAND_TIMEOUT_SECONDS = Math.floor((2 ** 31 - 1) / 1000);

/**
 * Parse the raw `brokeCode.commandTimeoutSeconds` value. Never throws. A value that is not an integer of at least 1
 * gives 120; a longer one than a timer can wait is capped, so the timeout still holds.
 */
export function parseCommandTimeout(raw: unknown): number {
  return isPositiveInteger(raw) ? Math.min(raw, MAX_COMMAND_TIMEOUT_SECONDS) : DEFAULT_COMMAND_TIMEOUT_SECONDS;
}

/** Context size of `model` under `limits`; no model gets the default, unknown. */
export function contextOf(limits: TurnLimits, model: string | undefined): ContextSize {
  const size = model === undefined ? undefined : limits.contextSizes.get(model);
  return size === undefined ? { size: DEFAULT_CONTEXT_SIZE, known: false } : { size, known: true };
}

/** Characters per token of a model no reply has taught a lower ratio (`ProviderSupport.ratio`). */
export const DEFAULT_RATIO = 4;
/** The lowest characters per token a model's ratio goes down to, whatever its replies report. */
export const MIN_RATIO = 2;

/**
 * Estimated tokens of a request made of `messages` for a model of `ratio` characters per token: the characters (UTF-16
 * code units) of their contents divided by the ratio, rounded up. A decision, not a tokenizer: the counts a provider
 * reports (`ReportedUsage`) arrive only with the reply, after the request was sized; they only teach the ratio of the
 * next requests (ADR 0006).
 */
export function estimateTokens(
  messages: readonly { content: string; toolCall?: { name: string; arguments: string } }[],
  ratio: number,
  tools?: readonly unknown[],
): number {
  return tokensOfCharacters(charactersOf(messages) + toolsCharacters(tools), ratio);
}

/**
 * What the estimate counts of `messages`: the UTF-16 code units of their contents and of a native call's name and
 * arguments (ADR 0009), no roles, no ids, no template tokens.
 */
export function charactersOf(
  messages: readonly { content: string; toolCall?: { name: string; arguments: string } }[],
): number {
  return messages.reduce(
    (total, message) =>
      total +
      message.content.length +
      (message.toolCall ? message.toolCall.name.length + message.toolCall.arguments.length : 0),
    0,
  );
}

/** What the estimate counts of a native request's tool definitions (ADR 0009): their JSON text; 0 for none. */
export function toolsCharacters(tools: readonly unknown[] | undefined): number {
  return tools && tools.length > 0 ? JSON.stringify(tools).length : 0;
}

/**
 * The estimate of `estimateTokens` for messages holding `characters` in all, for a caller that keeps a running sum.
 * [!]: Computed in whole tenths of the ratio (one decimal, from 2 to 4), so the result is exact: a floating-point
 * division is off by one in places (69 characters at 2.3 are 30 tokens, not 31).
 */
export function tokensOfCharacters(characters: number, ratio: number): number {
  return Math.ceil((characters * 10) / tenthsOf(ratio));
}

/** True when an estimate of `used` tokens leaves less than one eighth of `size` for the reply. */
export function fillsContext(used: number, size: number): boolean {
  return used > roomOf(size);
}

/**
 * Most characters a request may hold, at `ratio` characters per token, without filling a context of `contextSize`
 * tokens (`fillsContext`): the room of the context times the ratio, rounded down, exact in tenths.
 */
export function largestFittingCharacters(contextSize: number, ratio: number): number {
  return Math.floor((roomOf(contextSize) * tenthsOf(ratio)) / 10);
}

/**
 * The result budget: the most characters one tool result may hold for a model of `contextSize` tokens at `ratio`
 * characters per token, a fifth of the context, rounded down, exact in tenths. The three results a request never leaves
 * out (`KEPT_RECENT_STEPS`) then take three fifths of it, and the prompt still fits beside them.
 */
export function resultBudget(contextSize: number, ratio: number): number {
  return Math.floor((contextSize * tenthsOf(ratio)) / 50);
}

/** Tokens a request may use in a context of `size` tokens: seven eighths of it, one eighth left for the reply. */
function roomOf(size: number): number {
  return Math.floor((size * 7) / 8);
}

/** The ratio times 10 as an integer; a ratio always has one decimal at most. */
function tenthsOf(ratio: number): number {
  return Math.round(ratio * 10);
}

/** A context size typed in the input box: digits only, spaces around them trimmed, at least 1; else `undefined`. */
export function parseContextSizeInput(text: string): number | undefined {
  const trimmed = text.trim();
  if (!/^\d+$/.test(trimmed)) return undefined;
  const size = Number(trimmed);
  return isPositiveInteger(size) ? size : undefined;
}

/**
 * The user's `brokeCode.contextSizes` value with `model` set to `size`, its other entries kept. A value that is not a
 * plain object is replaced, since `parseLimits` reads it as empty anyway.
 */
export function withContextSize(current: unknown, model: string, size: number): Record<string, unknown> {
  return { ...(isPlainObject(current) ? current : {}), [model]: size };
}

/** A JSON-like object: its prototype is `Object.prototype` or none, so no class instance or array passes. */
function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function isPositiveInteger(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 1;
}
