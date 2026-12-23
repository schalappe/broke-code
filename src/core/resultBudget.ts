/**
 * @module resultBudget
 * How a tool cuts its result to the result budget (`resultBudget` in `limits.ts`, given as `ToolContext.resultBudget`):
 * at whole lines, its header and its notice included in the count. No `vscode` import.
 */
import type { ToolResult } from "./tools";
import { splitLines } from "./workspaceFiles";

/**
 * The result `render` builds, of at most `budget` characters. `render(room)` builds it with at most `room` characters
 * of content and says how many it `shown`; it is called again with less room while what surrounds the content (header,
 * fence, notice) takes the text over the budget. With no room left, the result is the wording alone, over the budget
 * or not: the model must still read what was left out. `firstLine`: the length of the content's first line, given when
 * more lines show with it; less room than that is tried only once that line alone, whole, is over the budget too.
 */
export function fitResult(
  budget: number,
  render: (room: number) => { result: ToolResult; shown: number; firstLine?: number },
): ToolResult {
  let room = budget;
  for (;;) {
    const { result, shown, firstLine = 0 } = render(room);
    const over = result.text.length - budget;
    if (over <= 0 || room === 0) return result;
    room = Math.max(firstLine, Math.min(room, shown) - over);
  }
}

/** How many of the first `lines`, joined by line breaks of one character, `room` characters hold. */
export function leadingLines(lines: readonly string[], room: number): number {
  let used = -1;
  for (const [index, line] of lines.entries()) {
    used += 1 + line.length;
    if (used > room) return index;
  }
  return lines.length;
}

/**
 * The first lines of `text` that `room` characters hold, each with its break as written. When the first line alone is
 * longer, its start: `lines` is then 1 and `partOf` the whole line's length. `room` counts each break as one character
 * and the last one as none.
 */
export function firstLines(text: string, room: number): { text: string; lines: number; partOf?: number } {
  const lines = splitLines(text);
  const count = leadingLines(lines.map(withoutBreak), room);
  if (count > 0 || lines.length === 0) return { text: lines.slice(0, count).join(""), lines: count };
  const first = withoutBreak(lines[0]!);
  return { text: startOf(first, room), lines: 1, partOf: first.length };
}

/** `text` without the line break that ends it, if any. */
export function withoutBreak(text: string): string {
  return text.replace(/(?:\r\n|\r|\n)$/, "");
}

/** The first `room` characters of `line`, one less rather than half a surrogate pair. */
export function startOf(line: string, room: number): string {
  const end = Math.min(room, line.length);
  return line.slice(0, splitsPair(line, end) ? end - 1 : end);
}

/** The last `room` characters of `line`, one less rather than half a surrogate pair. */
export function endOf(line: string, room: number): string {
  const start = Math.max(0, line.length - room);
  return line.slice(splitsPair(line, start) ? start + 1 : start);
}

/** Whether a cut of `line` at `index` parts a high surrogate from its low one. A lone surrogate is no pair. */
function splitsPair(line: string, index: number): boolean {
  return /^[\ud800-\udbff][\udc00-\udfff]$/.test(line.slice(Math.max(0, index - 1), index + 1));
}
