/**
 * @module commandOutput
 * What `run_command` keeps of a command's output: `CapturedOutput` holds the start and the end of one stream in bounded
 * memory and cuts it for the result, and `TemporaryOutputFiles` stores what a cut result leaves out, for the model to
 * read with `read_file` and `search`. No `vscode` import.
 */
import { createHash } from "node:crypto";
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MAX_MENTION_LINES } from "./mentions";
import { endOf, leadingLines, startOf } from "./resultBudget";

/** Bytes kept of each of stdout and stderr: also the largest text file `read_file` reads. */
const MAX_OUTPUT_BYTES = 1024 * 1024;
/** The end gets the larger share, of the bytes as of the lines: a test summary and the error come last. */
const START_BYTES = MAX_OUTPUT_BYTES / 4;
const END_BYTES = MAX_OUTPUT_BYTES - START_BYTES;
const START_LINES = 500;
const END_LINES = MAX_MENTION_LINES - START_LINES;
/** Bytes given up at the cut so the saved file, its line saying what was dropped included, stays within the cap. */
const DROPPED_LINE_ROOM = 128;
const NEWLINE = 10;
/** Leads to the path of a saved output, which ends the notice so the model copies nothing after it. */
const TOOLS_CAN_OPEN = "read_file and search (they cut very long lines) can open";

/**
 * Where a cut output is saved. `root`: the real path of the folder the files lie in, which the read tools may enter;
 * `undefined` before the first save. `save`: store `bytes` of `stream` and give the file's absolute path, or
 * `undefined` when it could not be stored, the cause logged; never throws.
 */
export type CommandOutputFiles = {
  root(): string | undefined;
  save(stream: string, bytes: Uint8Array): string | undefined;
};

/**
 * One output stream. Within 2,000 lines and 1 MiB it is kept whole; past them, its start and its end are, and the rest
 * is only counted, so memory stays bounded whatever the command writes. Lines end at `\n` only: a `\r` of a progress
 * bar stays inside its line.
 */
export class CapturedOutput {
  /** The first `START_BYTES`, then a ring holding the last `END_BYTES`. Copied into, so no chunk stays in memory. */
  private buffer: Buffer | undefined;
  private totalBytes = 0;
  private newlines = 0;
  private lastByte: number | undefined;

  /** Memory held for the stream, for the test of its bound. */
  get heldBytes(): number {
    return this.buffer?.length ?? 0;
  }

  push(chunk: Buffer): void {
    if (chunk.length === 0) return;
    this.buffer ??= Buffer.allocUnsafeSlow(MAX_OUTPUT_BYTES);
    for (let from = 0; from < chunk.length; ) {
      const inStart = this.totalBytes < START_BYTES;
      const at = inStart ? this.totalBytes : this.ringPosition();
      const copied = chunk.copy(this.buffer, at, from, from + (inStart ? START_BYTES : MAX_OUTPUT_BYTES) - at);
      from += copied;
      this.totalBytes += copied;
    }
    for (let index = chunk.indexOf(NEWLINE); index !== -1; index = chunk.indexOf(NEWLINE, index + 1)) this.newlines++;
    this.lastByte = chunk[chunk.length - 1];
  }

  /**
   * The stream as the result shows it: `name:` then its lines without the final line break, or `name: (empty)`. Over
   * the caps, its first 500 and last 1,500 lines, with one line between them saying how many are left out and naming
   * the file `files` saved the kept text in, if it did. A section longer than `room` characters is cut the same way, the
   * start a quarter of the room and the end the rest, at whole lines unless one line alone is longer than its part.
   */
  section(name: string, files: CommandOutputFiles | undefined, room = Number.POSITIVE_INFINITY): string {
    const text = this.text(name, files, room - name.length - 2);
    return text === "" ? `${name}: (empty)` : `${name}:\n${text}`;
  }

  private text(name: string, files: CommandOutputFiles | undefined, room: number): string {
    if (this.buffer === undefined) return "";
    if (this.totalBytes > MAX_OUTPUT_BYTES) return this.textPastByteCap(this.buffer, name, files, room);
    const bytes = this.buffer.subarray(0, this.totalBytes);
    const lines = linesOf(endAtCharacter(bytes));
    if (lines.length <= MAX_MENTION_LINES) {
      const whole = lines.join("\n");
      if (whole.length <= room) return whole;
    }
    const path = save(files, name, bytes);
    const where = path === undefined ? "" : `; ${TOOLS_CAN_OPEN} the whole ${name} saved in ${path}`;
    const notice = (omitted: number, cut: boolean) =>
      `[truncated: ${lineCount(omitted)} left out ${cut ? "or cut " : ""}here${where}]`;
    // [>]: Of 2,000 lines or fewer, the two parts overlap here; the shares of `room`, which the whole text passes, keep
    // them apart.
    const parts = { start: lines.slice(0, START_LINES), end: lines.slice(-END_LINES), startCut: false, endCut: false };
    return joinParts(parts, lines.length, notice, room);
  }

  private textPastByteCap(buffer: Buffer, name: string, files: CommandOutputFiles | undefined, room: number): string {
    const oldest = this.ringPosition();
    const ring = Buffer.concat([buffer.subarray(oldest), buffer.subarray(START_BYTES, oldest)]);
    // [>]: Each part gives up its bytes next to the cut, whose nearest one tells whether the part ends, or starts, on
    // a line end: a line shown in part must not count as shown.
    const start = endAtCharacter(buffer.subarray(0, START_BYTES - 1));
    const end = startAtCharacter(ring.subarray(DROPPED_LINE_ROOM));
    const startCut = buffer[START_BYTES - 1] !== NEWLINE && start[start.length - 1] !== NEWLINE;
    const endCut = ring[DROPPED_LINE_ROOM - 1] !== NEWLINE && end[0] !== NEWLINE;

    const startLines = linesOf(start);
    const endLines = linesOf(endAtCharacter(end));
    // [>]: The cut line's own line break opens the end part: what follows it is the first line to show.
    if (ring[DROPPED_LINE_ROOM - 1] !== NEWLINE && end[0] === NEWLINE) endLines.shift();
    const parts = {
      start: startLines.slice(0, START_LINES),
      end: endLines.slice(-END_LINES),
      startCut: startCut && startLines.length <= START_LINES,
      endCut: endCut && endLines.length <= END_LINES,
    };
    const totalLines = this.newlines + (this.lastByte === NEWLINE ? 0 : 1);

    const dropped = this.totalBytes - start.length - end.length;
    const path = save(files, name, Buffer.concat([start, Buffer.from(`\n[${dropped} bytes left out here]\n`), end]));
    const where =
      path === undefined ? "" : `; ${TOOLS_CAN_OPEN} the start and end of ${name}, at most 1 MiB, saved in ${path}`;
    const notice = (omitted: number) => `[truncated: ${lineCount(omitted)} left out or cut here${where}]`;
    return joinParts(parts, totalLines, notice, room);
  }

  /** Where the ring's next byte goes, which is where its oldest one lies once it is full. */
  private ringPosition(): number {
    return START_BYTES + ((this.totalBytes - START_BYTES) % END_BYTES);
  }
}

/**
 * The `stdout` and `stderr` sections, one under the other, in `room` characters: the shorter one takes half of it at
 * most, and the other what is left.
 */
export function outputSections(
  stdout: CapturedOutput,
  stderr: CapturedOutput,
  files: CommandOutputFiles | undefined,
  room: number,
): string {
  const both = room - 1;
  const half = Math.floor(both / 2);
  // [>]: Compared without `files`: only the sections the result shows save their output.
  if (stdout.section("stdout", undefined).length <= stderr.section("stderr", undefined).length) {
    const shorter = stdout.section("stdout", files, half);
    return `${shorter}\n${stderr.section("stderr", files, both - shorter.length)}`;
  }
  const shorter = stderr.section("stderr", files, half);
  return `${stdout.section("stdout", files, both - shorter.length)}\n${shorter}`;
}

/** The two parts shown of a stream. `startCut`, `endCut`: the part's line next to the cut shows only partly. */
type Parts = { start: string[]; end: string[]; startCut: boolean; endCut: boolean };

/**
 * `parts` narrowed to `room` characters, with `notice(omitted, cut)` between them: `omitted` counts the lines of the
 * stream's `totalLines` not shown whole, `cut` says one of them shows partly.
 */
function joinParts(
  parts: Parts,
  totalLines: number,
  notice: (omitted: number, cut: boolean) => string,
  room: number,
): string {
  const { start, end, startCut, endCut } = narrowed(parts, room - notice(totalLines, true).length - 2);
  const whole = start.length + end.length - (startCut ? 1 : 0) - (endCut ? 1 : 0);
  return [...start, notice(totalLines - whole, startCut || endCut), ...end].join("\n");
}

/** `parts` as they are when `room` characters hold them, else the start in a quarter of it and the end in the rest. */
function narrowed(parts: Parts, room: number): Parts {
  const { start, end } = parts;
  if (start.join("\n").length + end.join("\n").length <= room) return parts;
  const startRoom = Math.max(0, Math.floor(room / 4));
  const endRoom = Math.max(0, room - startRoom);
  const startCount = leadingLines(start, startRoom);
  const endCount = leadingLines([...end].reverse(), endRoom);
  const startAlone = startCount === 0 && start.length > 0;
  const endAlone = endCount === 0 && end.length > 0;
  return {
    start: startAlone ? [startOf(start[0]!, startRoom)] : start.slice(0, startCount),
    end: endAlone ? [endOf(end[end.length - 1]!, endRoom)] : end.slice(end.length - endCount),
    startCut: startAlone || (parts.startCut && startCount === start.length),
    endCut: endAlone || (parts.endCut && endCount === end.length),
  };
}

function lineCount(count: number): string {
  return `${count} ${count === 1 ? "line" : "lines"}`;
}

/** Save `bytes`, unless they hold a NUL byte: `read_file` refuses such a file as binary, so its path would mislead. */
function save(files: CommandOutputFiles | undefined, name: string, bytes: Buffer): string | undefined {
  return bytes.includes(0) ? undefined : files?.save(name, bytes);
}

/** The lines of `bytes`. A final line break ends the last line, not a new one. */
function linesOf(bytes: Buffer): string[] {
  const lines = new TextDecoder().decode(bytes).split("\n");
  if (lines[lines.length - 1] === "") lines.pop();
  return lines;
}

/** `bytes` without a UTF-8 character cut at their end. */
function endAtCharacter(bytes: Buffer): Buffer {
  let end = bytes.length;
  // [>]: The decoder would turn a cut character into U+FFFD, a character the command never wrote: drop it instead.
  let start = end - 1;
  while (start >= 0 && start > end - 4 && isContinuation(bytes[start]!)) start--;
  if (start < 0) return bytes;
  const lead = bytes[start]!;
  const length = lead >= 0xf0 ? 4 : lead >= 0xe0 ? 3 : lead >= 0xc0 ? 2 : 1;
  if (start + length > end) end = start;
  return bytes.subarray(0, end);
}

/** `bytes` without the rest of a UTF-8 character cut at their start: at most three bytes. */
function startAtCharacter(bytes: Buffer): Buffer {
  let start = 0;
  while (start < 3 && start < bytes.length && isContinuation(bytes[start]!)) start++;
  return bytes.subarray(start);
}

function isContinuation(byte: number): boolean {
  return (byte & 0xc0) === 0x80;
}

/** Files kept at once: with 1 MiB each at most, the folder stays under 20 MiB. */
export const MAX_OUTPUT_FILES = 20;

/**
 * Saves cut outputs in a private temporary folder of this window, made on the first save and removed by `dispose`; the
 * newest `MAX_OUTPUT_FILES` are kept. Synchronous: a result is settled in one step, also as the extension shuts down,
 * and a file of 1 MiB at most does not hold the host. A host that crashes leaves its folder to the system's cleanup.
 */
export class TemporaryOutputFiles implements CommandOutputFiles {
  private folder: string | undefined;
  /** Oldest first. */
  private paths: string[] = [];
  private disposed = false;

  constructor(private readonly parent: string = tmpdir()) {}

  root(): string | undefined {
    return this.folder;
  }

  save(stream: string, bytes: Uint8Array): string | undefined {
    // [>]: A command killed on deactivation may settle after the folder is gone: it must not make another.
    if (this.disposed) return undefined;
    try {
      const folder = this.usableFolder();
      // [>]: Named by content: a command failing the same way twice gives the same text, which the repeated error
      // check compares.
      const hash = createHash("sha256").update(bytes).digest("hex").slice(0, 16);
      const path = join(folder, `${stream}-${hash}.txt`);
      rmSync(path, { force: true });
      this.paths = [...this.paths.filter((kept) => kept !== path), path];
      // [!]: `wx` never follows a symlink a command may have put there.
      writeFileSync(path, bytes, { flag: "wx", mode: 0o600 });
      while (this.paths.length > MAX_OUTPUT_FILES) rmSync(this.paths.shift()!, { force: true });
      return path;
    } catch (error) {
      console.error("broke-code: could not save the command output", error);
      return undefined;
    }
  }

  /** Remove the folder and its files, and save nothing from now on. */
  dispose(): void {
    this.disposed = true;
    if (this.folder === undefined) return;
    try {
      rmSync(this.folder, { recursive: true, force: true });
    } catch (error) {
      console.error("broke-code: could not remove the command output folder", error);
    }
    this.folder = undefined;
  }

  /**
   * The folder, made when there is none. [!]: A command may write in the temporary folders, in Full access too, so one
   * could remove the folder or swap it for a symlink: it is then left alone and a new one made, never written through.
   */
  private usableFolder(): string {
    if (this.folder !== undefined && leadsToItself(this.folder)) return this.folder;
    // [>]: `mkdtemp` makes the folder 0700. Its real path is the one the read tools check paths against.
    this.folder = realpathSync(mkdtempSync(join(this.parent, "broke-code-output-")));
    this.paths = [];
    return this.folder;
  }
}

function leadsToItself(folder: string): boolean {
  try {
    return realpathSync(folder) === folder;
  } catch {
    // [>]: Gone, or no longer reachable: a new folder is needed either way.
    return false;
  }
}
