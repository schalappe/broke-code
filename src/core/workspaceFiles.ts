/**
 * @module workspaceFiles
 * Access to the workspace folders: the inside-workspace check, file reads under a size cap, one-level folder
 * listings, line truncation, and the write boundary with atomic writes. Mentions and the read tools (`tools.ts`)
 * read through it; the write tools (`writeTools.ts`) check and write through it.
 * Plain `node:fs`: v1 runs on local macOS folders only, and real files keep the boundary rules testable.
 */
import { randomBytes } from "node:crypto";
import { constants, type Dirent, type Stats } from "node:fs";
import { type FileHandle, link, lstat, mkdir, open, readdir, realpath, rename, stat, unlink } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";
import { MAX_PDF_BYTES, type PdfEnv, readPdfText } from "./pdfText";

/** A workspace folder: its name in a multi-root workspace and its absolute path. */
export type WorkspaceRoot = { name: string; path: string };

export type EntryKind = "file" | "folder";

/**
 * `missing`: no such path. `outsideWorkspace`: the path, symlinks resolved, is in no workspace folder.
 * `binary`: NUL byte in the first 8 KiB. `tooLarge`: over 1 MiB. `noSelectableText`: a PDF read as text (`readPdfText`)
 * whose pages, all read, hold no selectable character, such as a scan. `unreadable`: any other failure.
 */
export type AccessFailure = "missing" | "outsideWorkspace" | "binary" | "tooLarge" | "noSelectableText" | "unreadable";

/**
 * A file's whole text, a folder's direct children (folders suffixed with `/`), or why neither could be read.
 * `cutNote`: a PDF's text that is not whole (`readPdfText`), the line naming the pages not shown in full, kept out of
 * `text` so its lines are the pages' own; every reader that shows the text says it once.
 */
export type WorkspaceEntry =
  | { status: "ok"; kind: "file"; text: string; cutNote?: string }
  | { status: "ok"; kind: "folder"; entries: string[] }
  | { status: Exclude<AccessFailure, "unreadable">; kind: EntryKind }
  | { status: "unreadable"; kind: EntryKind; cause: string };

/**
 * Test seam: `beforeOpen` runs after the boundary check, where a concurrent rename could swap the path; `afterOpen`
 * (`readFileOutsideWorkspace` only) runs once the file is open, before its identity check; `pdf` replaces the programs
 * the PDF reader runs (`readPdfText`).
 */
export type RaceSeam = { beforeOpen?: () => Promise<void>; afterOpen?: () => Promise<void>; pdf?: PdfEnv };

const MAX_FILE_BYTES = 1024 * 1024;
const BINARY_PROBE_BYTES = 8 * 1024;
const MISSING_CODES = new Set(["ENOENT", "ENOTDIR"]);
/** A link whose target is gone, loops, or sits behind a folder we may not search: its kind cannot be known. */
const UNRESOLVED_LINK_CODES = new Set(["ENOENT", "ENOTDIR", "ELOOP", "EACCES", "EPERM"]);

/**
 * Read `path` inside `roots`. With several roots, a path starting with a root's name and `/` resolves against that
 * root only; any other relative path resolves against each root in turn, the first that holds it winning. Never
 * rejects. The kind of a path that could not be inspected is a guess: `folder` when it ends with `/`.
 *
 * `readOnlyRoots`: real paths of folders outside the workspace that reads may also enter, such as the folders of the
 * skills loaded in a conversation. Only an absolute path reaches them, read as written, and the path, symlinks
 * resolved, must stay in the deepest of them it is written in: a symlink to another of them, or to the workspace, is
 * outside. A root inside a workspace folder's real path adds nothing: its paths follow the workspace rules. The write boundary
 * (`locateWriteTarget`) never takes them.
 *
 * `pdf`: a file whose real path ends with `.pdf` (`isPdfPath`) reads as its selectable text (`readPdfText`), under
 * `MAX_PDF_BYTES`; a PDF read whole without selectable text is `noSelectableText`, any other failure `unreadable` with
 * the cause. Its `signal` (Stop) ends the PDF read, waiting, loading, or running. Only the user's and the model's
 * reads pass it (`readMention`, `read_file`). Without it a PDF is `binary`, whatever its bytes: instructions, skills,
 * and `list_files` read text files only, so a PDF's source never reaches the model as text. The write boundary
 * refuses a PDF (`locateWriteTarget`).
 */
export function readWorkspaceEntry(
  roots: WorkspaceRoot[],
  path: string,
  seam: RaceSeam = {},
  readOnlyRoots: readonly string[] = [],
  pdf?: PdfRead,
): Promise<WorkspaceEntry> {
  const guessed = path.endsWith("/") ? "folder" : "file";
  return readEntryAmong(roots, candidatePaths(roots, path, readOnlyRoots), guessed, seam, readOnlyRoots, pdf);
}

/**
 * Read the file or folder at `absolutePath`, held to the same boundary as `readWorkspaceEntry`: inside any of
 * `roots`, symlinks resolved. No folder name selects a root, so a custom name that prefixes the path (`/var`) never
 * reroutes it. For a file path the host builds itself, such as a folder's `AGENTS.md`, so the kind of a path that
 * could not be inspected is `file`. Never rejects.
 */
export function readWorkspaceEntryAt(roots: WorkspaceRoot[], absolutePath: string): Promise<WorkspaceEntry> {
  return readEntryAmong(roots, [resolve(absolutePath)], "file", {}, [], undefined);
}

/** A read that takes a PDF as its text, stopped by `signal`: see `readWorkspaceEntry`. */
export type PdfRead = { signal: AbortSignal };

/**
 * A path the PDF reader reads, the text readers refuse, and the write tools refuse: its real path's name ends with
 * `.pdf`, in any case, a file named `.pdf` included (`extname` gives none for it).
 */
export function isPdfPath(realPath: string): boolean {
  return basename(realPath).toLowerCase().endsWith(".pdf");
}

/** A PDF read without the PDF reader: never its bytes as text. */
const pdfAsBytes: WorkspaceEntry = { status: "binary", kind: "file" };

/** `readWorkspaceEntry` over absolute `candidates`, the first that exists winning. */
async function readEntryAmong(
  roots: WorkspaceRoot[],
  candidates: string[],
  guessedKind: EntryKind,
  seam: RaceSeam,
  readOnlyRoots: readonly string[],
  pdf: PdfRead | undefined,
): Promise<WorkspaceEntry> {
  try {
    const located = await locateCandidates(roots, candidates, readOnlyRoots);
    if (located.status !== "ok") return { status: located.status, kind: guessedKind };
    // [!]: Opening a FIFO or device could block forever or read without end.
    if (!isFileOrFolder(await stat(located.realPath))) return notFileOrFolder;
    await seam.beforeOpen?.();
    // [>]: Non-blocking, so a FIFO swapped in after the `stat` cannot hang the open.
    const handle = await open(located.realPath, constants.O_RDONLY | constants.O_NONBLOCK);
    try {
      const opened = await handle.stat();
      const checked = await insideOpenedPath(located.realRoots, located.realPath, opened);
      if (checked === undefined) return { status: "outsideWorkspace", kind: guessedKind };
      if (opened.isDirectory()) return { status: "ok", kind: "folder", entries: await listFolder(checked) };
      if (!opened.isFile()) return notFileOrFolder;
      if (isPdfPath(checked)) return pdf ? await readPdf(handle, pdf.signal, seam.pdf) : pdfAsBytes;
      return await readFile(handle);
    } finally {
      await handle.close();
    }
  } catch (error) {
    // [>]: Deleted between the boundary check and the read.
    if (MISSING_CODES.has(errorCode(error) ?? "")) return { status: "missing", kind: guessedKind };
    return { status: "unreadable", kind: guessedKind, cause: errorCode(error) ?? String(error) };
  }
}

const notFileOrFolder: WorkspaceEntry = { status: "unreadable", kind: "file", cause: "not a file or folder" };

/**
 * Read the file at absolute `path`, symlinks followed, under the same size cap and binary probe as
 * `readWorkspaceEntry`, with no workspace boundary: for a file the user keeps outside the workspace, such as
 * `~/.agents/AGENTS.md` or a personal skill's `SKILL.md`. Anything but a regular file is `unreadable`, and a PDF
 * (`isPdfPath`) is `binary`, judged by the real path that names the opened file (`openedRealPath`); a file no longer
 * named by `path` once open, gone from it included, is `unreadable`: only a path missing before the open is `missing`.
 * Never rejects. `seam`: as for `readWorkspaceEntry`, without `pdf`.
 */
export async function readFileOutsideWorkspace(path: string, seam: RaceSeam = {}): Promise<WorkspaceEntry> {
  const notFile: WorkspaceEntry = { status: "unreadable", kind: "file", cause: "not a file" };
  try {
    const realPath = await realpath(path);
    // [!]: Opening a FIFO or device could block forever or read without end.
    if (!(await stat(realPath)).isFile()) return notFile;
    await seam.beforeOpen?.();
    const handle = await open(realPath, constants.O_RDONLY | constants.O_NONBLOCK);
    try {
      const opened = await handle.stat();
      if (!opened.isFile()) return notFile;
      await seam.afterOpen?.();
      const checked = await openedRealPath(path, opened).catch((error: unknown) => {
        // [!]: Gone once open, the file changed while read: `missing` would leave it out as a file that never existed.
        if (MISSING_CODES.has(errorCode(error) ?? "")) return undefined;
        throw error;
      });
      if (checked === undefined) return { status: "unreadable", kind: "file", cause: "the file changed while read" };
      if (isPdfPath(checked)) return pdfAsBytes;
      return await readFile(handle);
    } finally {
      await handle.close();
    }
  } catch (error) {
    if (MISSING_CODES.has(errorCode(error) ?? "")) return { status: "missing", kind: "file" };
    return { status: "unreadable", kind: "file", cause: errorCode(error) ?? String(error) };
  }
}

function isFileOrFolder(info: Stats): boolean {
  return info.isFile() || info.isDirectory();
}

/**
 * `openedRealPath` of `path` when it lies inside a root, otherwise `undefined`: the only path that proves the handle
 * holds workspace bytes, and the one its file is judged by (`isPdfPath`), never a real path found before the open.
 */
async function insideOpenedPath(realRoots: string[], path: string, opened: Stats): Promise<string | undefined> {
  const checked = await openedRealPath(path, opened);
  return checked !== undefined && realRoots.some((root) => isInside(root, checked)) ? checked : undefined;
}

/**
 * The real path of `path`, symlinks resolved again after the open, when it names the file the handle described by
 * `opened` holds (same device and inode); `undefined` otherwise. The open goes by name, so any component may have
 * been swapped for a symlink since an earlier check: only a path naming the same device and inode tells what the
 * handle holds.
 *
 * [!]: This catches a committed symlink (a malicious repository) and a swap made before the open, but not a writer
 * that swaps again between the `realpath` and the `stat`: each check goes by name, and Node offers no check by handle.
 * Accepted: a process that can swap files during a read already runs with the user's rights and can read the file
 * itself.
 */
async function openedRealPath(path: string, opened: Stats): Promise<string | undefined> {
  const again = await realpath(path);
  const named = await stat(again);
  return named.dev === opened.dev && named.ino === opened.ino ? again : undefined;
}

/** One line: its text and the break that ends it, or the last text when no break follows it. Never empty. */
const LINE = /[^\r\n]*(?:\r\n|\r|\n)|[^\r\n]+$/g;

/**
 * The lines of `text`, each with its line break (`\r\n`, `\r`, or `\n`) as written. A final line break ends the last
 * line, not a new one; an empty text has no line.
 */
export function splitLines(text: string): string[] {
  return text.match(LINE) ?? [];
}

/**
 * `text` cut to its first `max` lines, split as `splitLines` splits them, the break after the last line kept dropped.
 * `lines`: lines kept.
 */
export function truncateLines(text: string, max: number): { text: string; lines: number; omitted: number } {
  const lines = splitLines(text);
  if (lines.length <= max) return { text, lines: lines.length, omitted: 0 };
  const kept = lines
    .slice(0, max)
    .join("")
    .replace(/(?:\r\n|\r|\n)$/, "");
  return { text: kept, lines: max, omitted: lines.length - max };
}

/**
 * Lines `start` to `end` of `text` (1-based, inclusive), at most `max` of them, split as `splitLines` splits them and
 * each kept with its break. An `end` past the last line reads to it. `last`: the last line shown, `start - 1` when none
 * is; `total`: the lines of `text`; `omitted`: the lines up to `end` (or the last line) that `max` left out.
 */
export function cutLineRange(
  text: string,
  start: number,
  end: number,
  max: number,
): { text: string; last: number; total: number; omitted: number } {
  const lines = splitLines(text);
  const total = lines.length;
  const asked = Math.max(start - 1, Math.min(end, total));
  const last = Math.min(asked, start - 1 + max);
  return { text: lines.slice(start - 1, last).join(""), last, total, omitted: asked - last };
}

/** The first `max` UTF-8 bytes of `pieces` joined, cut between characters. */
export function bytePrefix(pieces: Iterable<string>, max: number): string {
  const buffer = new Uint8Array(max);
  const encoder = new TextEncoder();
  const kept: string[] = [];
  let used = 0;
  for (const piece of pieces) {
    // [>]: `encodeInto` writes whole characters only, so `read` ends between two of them.
    const { read, written } = encoder.encodeInto(piece, buffer.subarray(used));
    kept.push(piece.slice(0, read));
    used += written;
    if (read < piece.length) break;
  }
  return kept.join("");
}

/**
 * A path that passed the boundary check: its real path, the real roots it must stay in (every workspace folder's, or
 * the one read-only root it is written in), and the first of them that holds it.
 */
export type LocatedPath = { status: "ok"; realPath: string; realRoots: string[]; realRoot: string };

/**
 * Real path of `path`, resolved as `readWorkspaceEntry` resolves it, `readOnlyRoots` included, and checked twice:
 * lexically first, so a path outside is refused without touching the disk (and without telling whether it exists),
 * then after resolving symlinks. Rejects on a disk error other than a missing path, such as `EACCES`.
 */
export function locateWorkspacePath(
  roots: WorkspaceRoot[],
  path: string,
  readOnlyRoots: readonly string[] = [],
): Promise<LocatedPath | { status: "missing" | "outsideWorkspace" }> {
  return locateCandidates(roots, candidatePaths(roots, path, readOnlyRoots), readOnlyRoots);
}

/**
 * `locateWorkspacePath` over absolute `candidates`, the first that exists winning. A candidate written inside a
 * workspace folder, or inside a read-only root that lies in a workspace folder's real path, must resolve inside one; a
 * candidate written inside another read-only root, inside the deepest root that holds it, since a loaded skill's
 * folder may sit inside another's.
 */
async function locateCandidates(
  roots: WorkspaceRoot[],
  candidates: string[],
  readOnlyRoots: readonly string[],
): Promise<LocatedPath | { status: "missing" | "outsideWorkspace" }> {
  // [>]: A path under a root that cannot be resolved fails its own `realpath`, so it reads as missing or unreadable.
  const realRoots = await realRootPaths(roots);
  const inside = candidates.flatMap((candidate) => {
    const readOnlyRoot = deepestRoot(readOnlyRoots, candidate);
    // [>]: A read-only root is a real path, so it is matched against the workspace folders' real paths: a workspace
    // skill's folder follows the workspace rules also in a workspace opened through a symlink.
    const workspace =
      roots.some((root) => isInside(resolve(root.path), candidate)) ||
      (readOnlyRoot !== undefined && realRoots.some((root) => isInside(root, readOnlyRoot)));
    return workspace || readOnlyRoot !== undefined ? [{ candidate, workspace, readOnlyRoot }] : [];
  });
  if (inside.length === 0) return { status: "outsideWorkspace" };

  for (const { candidate, workspace, readOnlyRoot } of inside) {
    const realPath = await realpath(candidate).catch((error: unknown) => {
      if (MISSING_CODES.has(errorCode(error) ?? "")) return undefined;
      throw error;
    });
    if (realPath === undefined) continue;
    const realRoot = workspace ? realRoots.find((root) => isInside(root, realPath)) : undefined;
    if (realRoot !== undefined) return { status: "ok", realPath, realRoots, realRoot };
    // [!]: The read-only root as given, never resolved again: a loaded skill's folder swapped for a symlink since its
    // discovery leads elsewhere, and what lies there stays outside.
    if (readOnlyRoot !== undefined && isInside(readOnlyRoot, realPath)) {
      return { status: "ok", realPath, realRoots: [readOnlyRoot], realRoot: readOnlyRoot };
    }
    return { status: "outsideWorkspace" };
  }
  return { status: "missing" };
}

/** The `candidates` inside a root as written, symlinks unresolved: the first check, which never touches the disk. */
function lexicallyInside(roots: WorkspaceRoot[], candidates: string[]): string[] {
  return candidates.filter((candidate) => roots.some((root) => isInside(resolve(root.path), candidate)));
}

/** The real paths of the roots that resolve, in order: what a path must lie in once its symlinks are resolved. */
async function realRootPaths(roots: WorkspaceRoot[]): Promise<string[]> {
  return (await resolveWorkspaceRoots(roots)).resolved.map((entry) => entry.realRoot);
}

/**
 * The roots that resolve, in order, each under its own name at its real path: a real path found inside one is inside it
 * as written. A root that no longer resolves is left out.
 */
export async function realWorkspaceRoots(roots: WorkspaceRoot[]): Promise<WorkspaceRoot[]> {
  return (await resolveWorkspaceRoots(roots)).resolved.map(({ root, realRoot }) => ({
    name: root.name,
    path: realRoot,
  }));
}

/**
 * The roots that resolve, in order, each with its real path, and those that do not (deleted, unmounted, a parent
 * denying access), each with the error code. A caller that covers every root must report the unresolved ones.
 */
export async function resolveWorkspaceRoots(roots: WorkspaceRoot[]): Promise<{
  resolved: { root: WorkspaceRoot; realRoot: string }[];
  unresolved: { root: WorkspaceRoot; cause: string }[];
}> {
  const outcomes = await Promise.all(
    roots.map((root) =>
      realpath(root.path).then(
        (realRoot) => ({ root, realRoot }),
        (error: unknown) => ({ root, cause: errorCode(error) ?? String(error) }),
      ),
    ),
  );
  const resolved: { root: WorkspaceRoot; realRoot: string }[] = [];
  const unresolved: { root: WorkspaceRoot; cause: string }[] = [];
  for (const outcome of outcomes) {
    if ("realRoot" in outcome) resolved.push(outcome);
    else unresolved.push(outcome);
  }
  return { resolved, unresolved };
}

/**
 * The absolute paths `path` may stand for, in order. A custom folder name may hold `/` (`libs/core`): the longest
 * name that prefixes the path wins. An absolute path inside one of `readOnlyRoots` stands for itself only, so a folder
 * name that prefixes it (`/private`) never reroutes it into the workspace.
 */
function candidatePaths(roots: WorkspaceRoot[], path: string, readOnlyRoots: readonly string[] = []): string[] {
  if (isAbsolute(path) && deepestRoot(readOnlyRoots, resolve(path)) !== undefined) return [resolve(path)];
  return workspaceCandidates(roots, path);
}

/** The deepest of `roots` that holds absolute `path` as written, or `undefined`. */
function deepestRoot(roots: readonly string[], path: string): string | undefined {
  return roots.filter((root) => isInside(root, path)).sort((a, b) => b.length - a.length)[0];
}

function workspaceCandidates(roots: WorkspaceRoot[], path: string): string[] {
  const named =
    roots.length > 1
      ? roots
          .filter((root) => path === root.name || path.startsWith(`${root.name}/`))
          .sort((a, b) => b.name.length - a.name.length)[0]
      : undefined;
  if (named) return [resolve(named.path, path.slice(named.name.length + 1))];
  return roots.map((root) => resolve(root.path, path));
}

/** True when absolute `path` is `root` or inside it, compared as written: resolve symlinks first where they matter. */
export function isInside(root: string, path: string): boolean {
  const rest = relative(root, path);
  return rest === "" || (rest !== ".." && !rest.startsWith("../") && !isAbsolute(rest));
}

async function readFile(handle: FileHandle): Promise<WorkspaceEntry> {
  const bytes = await readTextBytes(handle);
  if (typeof bytes === "string") return { status: bytes, kind: "file" };
  return { status: "ok", kind: "file", text: new TextDecoder().decode(bytes) };
}

/**
 * The selectable text of the PDF behind the checked `handle`: its bytes, never its path, go to the reader, and they
 * are read only once the read holds a slot (`readPdfText`).
 */
async function readPdf(handle: FileHandle, signal: AbortSignal, env?: PdfEnv): Promise<WorkspaceEntry> {
  const load = async (halted: () => boolean) => (await readCappedBytes(handle, MAX_PDF_BYTES, halted)) ?? "tooLarge";
  const read = await readPdfText(load, signal, env);
  if (read.status === "failed") return { status: "unreadable", kind: "file", cause: read.cause };
  if (read.status === "noSelectableText") return { status: "noSelectableText", kind: "file" };
  const cutNote = read.cutNote === undefined ? {} : { cutNote: read.cutNote };
  return { status: "ok", kind: "file", text: read.text, ...cutNote };
}

/** The bytes of a text file under the size cap, or why it is not one. */
async function readTextBytes(handle: FileHandle): Promise<Buffer | "tooLarge" | "binary"> {
  const bytes = await readCappedBytes(handle, MAX_FILE_BYTES);
  if (bytes === undefined) return "tooLarge";
  if (looksBinary(bytes)) return "binary";
  return bytes;
}

/** Bytes one `handle.read` asks for at most, so a halted load stops after at most this much more. */
const READ_CHUNK_BYTES = 1024 * 1024;

/**
 * The whole content behind `handle`, `undefined` when it is over `max` bytes, or `halted` once `halted()` says so,
 * asked before each chunk.
 */
async function readCappedBytes(handle: FileHandle, max: number): Promise<Buffer | undefined>;
async function readCappedBytes(
  handle: FileHandle,
  max: number,
  halted: () => boolean,
): Promise<Buffer | undefined | "halted">;
async function readCappedBytes(
  handle: FileHandle,
  max: number,
  halted: () => boolean = () => false,
): Promise<Buffer | undefined | "halted"> {
  // [>]: Read one byte past the cap rather than trust `stat`: the file may grow after it. The buffer grows with the
  // file, so a small PDF never takes 32 MiB.
  let buffer = Buffer.alloc(Math.min(max + 1, 64 * 1024));
  let size = 0;
  for (;;) {
    if (halted()) return "halted";
    if (size === buffer.length) {
      if (size > max) return undefined;
      const grown = Buffer.alloc(Math.min(max + 1, buffer.length * 2));
      buffer.copy(grown, 0, 0, size);
      buffer = grown;
    }
    const length = Math.min(buffer.length - size, READ_CHUNK_BYTES);
    const { bytesRead } = await handle.read(buffer, size, length, size);
    if (bytesRead === 0) return buffer.subarray(0, size);
    size += bytesRead;
  }
}

/** The readers' binary probe: a NUL byte in the first 8 KiB. */
function looksBinary(bytes: Buffer): boolean {
  return bytes.subarray(0, BINARY_PROBE_BYTES).includes(0);
}

/**
 * Why a write cannot go ahead, beyond the read failures. `symlink`: the path is a symbolic link that stays inside the
 * workspace. `folder`: the path is a folder. `notText`: the file is not valid UTF-8, so its text would not round-trip.
 * `pdf`: the path ends with `.pdf`, which the read tools show as its text (`readWorkspaceEntry`'s `pdf`).
 */
export type WriteFailure = AccessFailure | "symlink" | "folder" | "notText" | "pdf";

/**
 * Where a write to a path lands. `path`: the absolute path that passed the check, symlinks unresolved, to give back to
 * `writeWorkspaceFile`. `before`: the file's whole text, `undefined` when it does not exist yet.
 */
export type WriteTarget =
  | { status: "ok"; path: string; before: string | undefined }
  | { status: Exclude<WriteFailure, "unreadable"> }
  | { status: "unreadable"; cause: string };

/**
 * A target that passed the check, with what the write needs: its real path, the folders to create, in order, and the
 * permission bits of the file there (`undefined` for a new file).
 */
type CheckedTarget = {
  status: "ok";
  path: string;
  before: string | undefined;
  mode: number | undefined;
  realPath: string;
  realRoots: string[];
  newFolders: string[];
};

/**
 * Why `text` would not read back identically once written as UTF-8. `tooLarge`: over 1 MiB, past the readers' cap.
 * `binary`: a NUL character in its first 8 KiB, the readers' binary probe. `notUtf8`: an unpaired UTF-16 surrogate,
 * which UTF-8 cannot encode (`Buffer.from` would write U+FFFD instead).
 */
export type UnwritableText = "tooLarge" | "binary" | "notUtf8";

/** Why `text` cannot be written so the file reads back as exactly `text`, or `undefined` when it can. */
export function unwritableText(text: string): UnwritableText | undefined {
  const bytes = Buffer.from(text);
  if (bytes.length > MAX_FILE_BYTES) return "tooLarge";
  if (bytes.toString("utf8") !== text) return "notUtf8";
  if (looksBinary(bytes)) return "binary";
  return undefined;
}

/**
 * Check a write to `path` inside `roots` and read what the file holds now. The path resolves as `readWorkspaceEntry`
 * resolves it; a path that exists nowhere goes to the first folder that may hold it. The deepest existing folder
 * above the file must resolve inside a workspace folder, the file itself must not be a symlink, and an existing file
 * is read as `readWorkspaceEntry` reads it, its handle checked to be the file at that path. Never writes; never
 * rejects. `seam`: for tests, `beforeOpen` runs between the file's check and its read.
 */
export async function locateWriteTarget(
  roots: WorkspaceRoot[],
  path: string,
  seam: RaceSeam = {},
): Promise<WriteTarget> {
  const checked = await checkWriteTarget(roots, candidatePaths(roots, path), seam);
  return checked.status === "ok" ? { status: "ok", path: checked.path, before: checked.before } : checked;
}

/**
 * What applying a change did. `written`: the new text took the file's place at `realPath`, its folder's real path plus
 * its name. `alreadyWritten`: the file already holds the new text, so running twice changes nothing.
 * `changed`: the file no longer holds the planned text, or the path no longer leads where it did; nothing is written.
 * `notWritten`: a disk failure (`cause`) stopped the write; the file is as it was, but folders created for it stay.
 * `unwritable`: the new text would not read back identically (`reason`, see `unwritableText`); nothing is touched.
 * The check's refusals come back as `locateWriteTarget` gives them. `leftover`: the temporary file could not be
 * removed (`cause`); it sits in the file's folder under `name`.
 */
export type WriteOutcome = (
  | { status: "written"; realPath: string }
  | { status: "alreadyWritten" | "changed" }
  | Exclude<WriteTarget, { status: "ok" }>
  | { status: "notWritten"; cause: string }
  | { status: "unwritable"; reason: UnwritableText }
) & { leftover?: { name: string; cause: string } };

/**
 * Test seam of `writeWorkspaceFile`: each hook runs where a concurrent change could land. `afterCheck`: before the
 * missing folders are created. `afterTempWritten`: once the new text is on disk, before the last check.
 * `afterLastCheck`: right before the new text takes the file's place.
 */
export type WriteSeam = {
  afterCheck?: () => Promise<void>;
  afterTempWritten?: () => Promise<void>;
  afterLastCheck?: () => Promise<void>;
};

/**
 * Write `after` to the file at `path`, a path `locateWriteTarget` returned, atomically: the file holds either its
 * old text or `after`, never a mix or nothing, even after a crash. Checked again first; missing folders are created;
 * `after` goes to a new temporary file in the same folder (`.<name>.broke-code-<random>.tmp`, the name cut so it fits
 * in 255 bytes), flushed to disk. Then the target is checked a last time (inside the workspace, not a symlink, still
 * holding `before`), the temporary file gets the old file's permission bits, and it takes the file's place: renamed
 * over an existing file, or linked to a new name, which fails rather than replace a file created meanwhile. Until
 * then the staged copy of an existing file is readable by its owner only. Never rejects.
 *
 * [!]: Accepted costs of replacing the file rather than writing into it: a hard link to it keeps the old text, and
 * its owner, extended attributes, and ACLs are not kept; a folder that holds the file must be writable. A crash
 * before the swap leaves the temporary file behind, recognizable by its name, and so does a folder renamed during
 * the write, which carries it out of the cleanup's reach.
 * [!]: The last check reads the file by name, then the rename goes by name: a write landing between the two is
 * overwritten, as a swap between the checks and the open is accepted for reads. Node offers no compare-and-swap on a
 * path; the window is one read long.
 */
export async function writeWorkspaceFile(
  roots: WorkspaceRoot[],
  path: string,
  before: string | undefined,
  after: string,
  seam: WriteSeam = {},
): Promise<WriteOutcome> {
  // [>]: Before the disk: a text that would read back otherwise could neither be read nor applied twice.
  const unwritable = unwritableText(after);
  if (unwritable !== undefined) return { status: "unwritable", reason: unwritable };
  const first = await checkWriteTarget(roots, [resolve(path)]);
  if (first.status !== "ok") return first;
  if (first.before === after) return { status: "alreadyWritten" };
  if (first.before !== before) return { status: "changed" };
  try {
    await seam.afterCheck?.();
    // [!]: A missing folder swapped for a symlink out after the check makes `mkdir` create the next one outside, empty,
    // before the folder check below refuses the write. Out of scope, as for reads: such a swapper already runs with the
    // user's rights.
    for (const folder of first.newFolders) {
      await mkdir(folder).catch((error: unknown) => {
        // [>]: Created meanwhile; the folder check below tells whether it still leads inside.
        if (errorCode(error) !== "EEXIST") throw error;
      });
    }
    const moved = await folderMoved(first);
    if (moved !== undefined) return { status: moved };
    const temp = join(dirname(first.realPath), temporaryName(basename(first.realPath)));
    // [>]: A new file gets the default bits (0o666 less the umask) like any other new file, so staging at them shows
    // nothing more than the file will; reading the umask itself (`process.umask()`) is racy across threads.
    const mode = first.mode === undefined ? 0o666 : 0o600;
    const flags = constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW;
    const handle = await open(temp, flags, mode);
    let outcome: WriteOutcome;
    try {
      outcome = await swapIn(roots, first, handle, temp, after, seam);
    } catch (error) {
      outcome = notWritten(error);
    }
    const leftover = await removeTemporaryFile(temp);
    return leftover === undefined ? outcome : { ...outcome, leftover };
  } catch (error) {
    return notWritten(error);
  }
}

/**
 * What removing a file did. `alreadyRemoved`: nothing is at the path, so running twice changes nothing. `changed`: the
 * file holds other text than expected; it stays. `notRemoved`: a disk failure (`cause`) stopped the removal; the file
 * stays. The check's refusals come back as `locateWriteTarget` gives them; the file stays.
 */
export type RemoveOutcome =
  | { status: "removed" | "alreadyRemoved" | "changed" }
  | Exclude<WriteTarget, { status: "ok" }>
  | { status: "notRemoved"; cause: string };

/**
 * Remove the file at absolute `path` inside `roots` only when it still holds exactly `expected`, with the checks of
 * `writeWorkspaceFile`'s last check: its folder resolves inside a workspace folder, the file is a regular file and not a
 * symlink, the open handle is that file, and it holds `expected`, byte for byte. Then the folder is checked to still
 * lead where it did, and the file is unlinked. Folders above it stay. Never rejects. `seam`: for tests, `afterCheck`
 * runs between the check and the folder's second look.
 *
 * [!]: As for the write, the check reads the file by name, then the unlink goes by name: a write landing between the
 * two is lost with the file. The window is one `realpath` long.
 */
export async function removeWorkspaceFile(
  roots: WorkspaceRoot[],
  path: string,
  expected: string,
  seam: Pick<WriteSeam, "afterCheck"> = {},
): Promise<RemoveOutcome> {
  const checked = await checkWriteTarget(roots, [resolve(path)]);
  if (checked.status === "missing") return { status: "alreadyRemoved" };
  if (checked.status !== "ok") return checked;
  if (checked.before === undefined) return { status: "alreadyRemoved" };
  if (checked.before !== expected) return { status: "changed" };
  try {
    await seam.afterCheck?.();
    const moved = await folderMoved(checked);
    if (moved !== undefined) return { status: moved };
    await unlink(checked.realPath);
    return { status: "removed" };
  } catch (error) {
    // [>]: Removed meanwhile, or its folder with it: what was asked holds.
    if (MISSING_CODES.has(errorCode(error) ?? "")) return { status: "alreadyRemoved" };
    return { status: "notRemoved", cause: errorCode(error) ?? String(error) };
  }
}

/** Bytes a file name may hold on macOS (APFS, HFS+). */
const NAME_MAX_BYTES = 255;
const TEMPORARY_SUFFIX_BYTES = ".broke-code-".length + 12 + ".tmp".length;

/** `.<name>.broke-code-<12 hex>.tmp`, `name` cut to whole characters so the result fits in `NAME_MAX_BYTES`. */
function temporaryName(name: string): string {
  const budget = NAME_MAX_BYTES - ".".length - TEMPORARY_SUFFIX_BYTES;
  let prefix = "";
  let bytes = 0;
  // [>]: `for...of` walks code points, so a cut never splits a UTF-8 sequence.
  for (const char of name) {
    const size = Buffer.byteLength(char);
    if (bytes + size > budget) break;
    prefix += char;
    bytes += size;
  }
  return `.${prefix}.broke-code-${randomBytes(6).toString("hex")}.tmp`;
}

/** Stage `after` through `handle` in the temporary file `temp`, then put it at `checked`'s path once checked again. */
async function swapIn(
  roots: WorkspaceRoot[],
  checked: CheckedTarget,
  handle: FileHandle,
  temp: string,
  after: string,
  seam: WriteSeam,
): Promise<WriteOutcome> {
  let refused: WriteOutcome | undefined;
  try {
    refused = await stage(roots, checked, handle, after, seam);
  } finally {
    await handle.close();
  }
  if (refused !== undefined) return refused;
  await seam.afterLastCheck?.();

  if (checked.before !== undefined) {
    await rename(temp, checked.realPath);
    return { status: "written", realPath: checked.realPath };
  }
  // [>]: `link` never replaces an existing name, unlike `rename`: a file created since the last check stays.
  return link(temp, checked.realPath).then(
    () => ({ status: "written", realPath: checked.realPath }),
    (error: unknown) => {
      if (errorCode(error) === "EEXIST") return { status: "changed" };
      throw error;
    },
  );
}

/**
 * Write `after` through `handle`, flush it, and check the target a last time; once it passes, give the staged file
 * the old file's bits. The refusal, or `undefined` when the staged file may take the target's place.
 */
async function stage(
  roots: WorkspaceRoot[],
  checked: CheckedTarget,
  handle: FileHandle,
  after: string,
  seam: WriteSeam,
): Promise<WriteOutcome | undefined> {
  const bytes = Buffer.from(after);
  let written = 0;
  while (written < bytes.length) {
    written += (await handle.write(bytes, written, bytes.length - written, written)).bytesWritten;
  }
  await handle.sync();
  await seam.afterTempWritten?.();

  const last = await checkWriteTarget(roots, [checked.path]);
  if (last.status !== "ok") return last;
  if (last.realPath !== checked.realPath || last.newFolders.length > 0) return { status: "changed" };
  if (last.before === after) return { status: "alreadyWritten" };
  if (last.before !== checked.before) return { status: "changed" };
  if (checked.mode !== undefined) {
    // [>]: By handle, so no umask narrows the bits, and only now, so a refused text never left the owner's hands.
    await handle.chmod(checked.mode);
    await handle.sync();
  }
  return undefined;
}

/** Why the folder of `checked` no longer leads where it did once its missing folders exist, if it does not. */
async function folderMoved(checked: CheckedTarget): Promise<"outsideWorkspace" | "changed" | undefined> {
  const folder = dirname(checked.realPath);
  const now = await realpath(folder);
  if (now === folder) return undefined;
  return checked.realRoots.some((root) => isInside(root, now)) ? "changed" : "outsideWorkspace";
}

/** Remove the temporary file at `temp`, gone already once renamed; why it could not be removed, otherwise. */
async function removeTemporaryFile(temp: string): Promise<{ name: string; cause: string } | undefined> {
  try {
    await unlink(temp);
    return undefined;
  } catch (error) {
    if (errorCode(error) === "ENOENT") return undefined;
    return { name: basename(temp), cause: errorCode(error) ?? String(error) };
  }
}

function notWritten(error: unknown): WriteOutcome {
  return { status: "notWritten", cause: errorCode(error) ?? String(error) };
}

/** `locateWriteTarget` over absolute `candidates`, the first that exists winning. Never rejects. */
async function checkWriteTarget(
  roots: WorkspaceRoot[],
  candidates: string[],
  seam: RaceSeam = {},
): Promise<CheckedTarget | Exclude<WriteTarget, { status: "ok" }>> {
  try {
    const inside = lexicallyInside(roots, candidates);
    if (inside.length === 0) return { status: "outsideWorkspace" };
    const path = (await firstExisting(inside)) ?? inside[0]!;
    if (roots.some((root) => resolve(root.path) === path)) return { status: "folder" };

    const realRoots = await realRootPaths(roots);
    const ancestor = await deepestFolder(dirname(path));
    if (!realRoots.some((root) => isInside(root, ancestor.realPath))) return { status: "outsideWorkspace" };
    if (!(await stat(ancestor.realPath)).isDirectory()) return { status: "unreadable", cause: "ENOTDIR" };
    const newFolders = ancestor.missing.map((_, index) =>
      join(ancestor.realPath, ...ancestor.missing.slice(0, index + 1)),
    );
    const realPath = join(ancestor.realPath, ...ancestor.missing, basename(path));
    const target = { status: "ok" as const, path, realPath, realRoots, newFolders };
    // [!]: The read tools show a PDF as its text, never its bytes, so a write could not round-trip it, even an
    // all-ASCII one the binary probe would let through. By name, as the readers decide: a `.txt` holding `%PDF` is text.
    // Checked last, here for a new file and in `readWriteTarget` for an existing one, so it never hides a symlink, a
    // folder, or a path outside the workspace.
    const created = isPdfPath(realPath)
      ? { status: "pdf" as const }
      : { ...target, before: undefined, mode: undefined };
    if (newFolders.length > 0) return created;

    const info = await lstat(realPath).catch((error: unknown) => {
      if (MISSING_CODES.has(errorCode(error) ?? "")) return undefined;
      throw error;
    });
    if (info === undefined) return created;
    if (info.isSymbolicLink()) {
      const linked = await realpath(realPath).catch(() => undefined);
      const stays = linked !== undefined && realRoots.some((root) => isInside(root, linked));
      return { status: stays ? "symlink" : "outsideWorkspace" };
    }
    if (info.isDirectory()) return { status: "folder" };
    if (!info.isFile()) return { status: "unreadable", cause: "not a file" };
    await seam.beforeOpen?.();
    const read = await readWriteTarget(realPath, realRoots);
    return "text" in read ? { ...target, before: read.text, mode: read.mode } : read;
  } catch (error) {
    // [>]: Deleted between the check and the read.
    if (MISSING_CODES.has(errorCode(error) ?? "")) return { status: "missing" };
    return { status: "unreadable", cause: errorCode(error) ?? String(error) };
  }
}

/** The text of the regular file at `realPath`, every byte kept, a byte order mark included, and its permission bits. */
async function readWriteTarget(
  realPath: string,
  realRoots: string[],
): Promise<{ text: string; mode: number } | Exclude<WriteTarget, { status: "ok" }>> {
  const handle = await open(realPath, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const opened = await handle.stat();
    const checked = await insideOpenedPath(realRoots, realPath, opened);
    if (checked === undefined) return { status: "outsideWorkspace" };
    if (!opened.isFile()) return { status: "unreadable", cause: "not a file" };
    if (isPdfPath(checked)) return { status: "pdf" };
    const bytes = await readTextBytes(handle);
    if (typeof bytes === "string") return { status: bytes };
    try {
      // [>]: Permission bits only: setting the sticky bit on a file fails on macOS (`EFTYPE`) for anyone but root.
      return {
        text: new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes),
        mode: opened.mode & 0o777,
      };
    } catch {
      return { status: "notText" };
    }
  } finally {
    await handle.close();
  }
}

/** The first of `paths` that exists, symlinks not followed at its last component. */
async function firstExisting(paths: string[]): Promise<string | undefined> {
  for (const path of paths) {
    const found = await lstat(path).then(
      () => true,
      (error: unknown) => {
        if (MISSING_CODES.has(errorCode(error) ?? "")) return false;
        throw error;
      },
    );
    if (found) return path;
  }
  return undefined;
}

/** The real path of the deepest existing ancestor of absolute `folder`, itself included, and the names below it. */
async function deepestFolder(folder: string): Promise<{ realPath: string; missing: string[] }> {
  const missing: string[] = [];
  let current = folder;
  for (;;) {
    try {
      return { realPath: await realpath(current), missing };
    } catch (error) {
      const parent = dirname(current);
      if (!MISSING_CODES.has(errorCode(error) ?? "") || parent === current) throw error;
      missing.unshift(basename(current));
      current = parent;
    }
  }
}

/**
 * Children of the folder at `realPath`, checked by the caller through its open handle. Node lists by name only, so
 * a swap between that check and `readdir` could list another folder; it leaks names, never file contents.
 */
async function listFolder(realPath: string): Promise<string[]> {
  const children = await readdir(realPath, { withFileTypes: true });
  const listed = await Promise.all(
    children.map(async (child) => ({
      name: child.name,
      folder: child.isDirectory() || (await isFolderLink(realPath, child)),
    })),
  );
  return listed
    .sort((a, b) => compareNames(a.name, b.name))
    .map((child) => (child.folder ? `${child.name}/` : child.name));
}

/** The order of a folder listing: by UTF-16 code unit, so it never depends on the locale. */
export function compareNames(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

/** True for a symlink whose target is a folder; a link whose target cannot be checked is listed as a plain name. */
async function isFolderLink(folder: string, child: Dirent): Promise<boolean> {
  if (!child.isSymbolicLink()) return false;
  const target = await stat(join(folder, child.name)).catch((error: unknown) => {
    if (UNRESOLVED_LINK_CODES.has(errorCode(error) ?? "")) return undefined;
    throw error;
  });
  return target?.isDirectory() ?? false;
}

function errorCode(error: unknown): string | undefined {
  const code = (error as { code?: unknown } | null)?.code;
  return typeof code === "string" ? code : undefined;
}
