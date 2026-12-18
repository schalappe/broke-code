/**
 * @module pdfText
 * The selectable text of a PDF, for `read_file` and `@<path>` mentions (`readWorkspaceEntry`'s `pdf` option). macOS
 * PDFKit parses the checked bytes in a child process: `osascript` running a JavaScript for Automation script, under
 * `sandbox-exec` with `PDF_SANDBOX_PROFILE`, which denies the network, every write, reading file contents where user
 * data usually lives, and starting another program (see its comment for what it still allows). The bytes arrive over
 * stdin and the text leaves over stdout, so the child needs no path. Nothing to install: both programs ship with
 * macOS. At most `MAX_ACTIVE_PDF_READS` reads hold their bytes and a child at once, and at most
 * `MAX_WAITING_PDF_READS` more wait; the child is killed past `PDF_TIMEOUT_MS`, past `MAX_CHILD_OUTPUT_BYTES`, or when
 * the read's signal (Stop) aborts. Loading the bytes and running the child share one deadline, `PDF_TIMEOUT_MS`. PDFKit runs no PDF script or action when it parses a document or reads its text,
 * and no OCR: a page without selectable text, such as a scan, reads as such. No `vscode` import. Model-facing text is
 * English, never localized.
 */
import { spawn } from "node:child_process";
import { SANDBOX_EXEC } from "./fullAccess";

/** Bytes of a PDF read; a larger one is refused whole. A text file's cap (1 MiB) would refuse most PDFs. */
export const MAX_PDF_BYTES = 32 * 1024 * 1024;
/** Pages whose text is read; the pages after them are named in the cut note. */
export const MAX_PDF_PAGES = 2000;
/** UTF-8 bytes of the text a PDF read gives, its page lines and cut note included: a text file's cap. */
export const MAX_PDF_TEXT_BYTES = 1024 * 1024;
/**
 * How long a PDF read may take, its bytes loaded and its child run, before it stops: the child is killed, and the load
 * stops at its next chunk. Measured: a 24 MB, 457-page PDF takes about 2 seconds.
 */
export const PDF_TIMEOUT_MS = 30_000;
/** PDF reads that hold their bytes (up to `MAX_PDF_BYTES` each) and a child at once, across every caller. */
export const MAX_ACTIVE_PDF_READS = 2;
/** PDF reads that may wait for a free slot; one more is refused at once rather than queued without bound. */
export const MAX_WAITING_PDF_READS = 8;

/** The child's stdout cap: the page texts it sends stop past `MAX_PDF_TEXT_BYTES` characters, at most 6 bytes each in JSON. */
const MAX_CHILD_OUTPUT_BYTES = 8 * 1024 * 1024;
/** Characters of the child's error output logged on a failure; never given to the model. */
const MAX_STDERR_CHARS = 500;
const OSASCRIPT = "/usr/bin/osascript";
/** Room kept under `MAX_PDF_TEXT_BYTES` for the cut note. */
const NOTE_BYTES = 256;
/** Characters of page text the child sends at most: one past the byte cap, so text it kept whole may still be cut. */
const MAX_CHILD_CHARS = MAX_PDF_TEXT_BYTES + 1;

/**
 * The text of a PDF with its page lines, or why there is none. `cutNote`: present when a page is not shown whole, a
 * line naming those pages, kept out of `text` so the text's lines are the pages' own. `noSelectableText`: every page was read whole and none
 * holds a selectable character, such as a scan. `failed`: any other reason, its `cause` a clause for "the path could
 * not be read (...)", a read that stopped before the end with no text found among them.
 */
export type PdfText =
  | { status: "ok"; text: string; cutNote?: string }
  | { status: "noSelectableText" }
  | { status: "failed"; cause: string };

/**
 * What `readPdfText` runs, for tests: `sandboxExec` (`SANDBOX_EXEC`), `osascript` (`/usr/bin/osascript`), and
 * `timeoutMs` (`PDF_TIMEOUT_MS`).
 */
export type PdfEnv = { sandboxExec?: string; osascript?: string; timeoutMs?: number };

/**
 * The child's sandbox. [!]: Default-allow, so it narrows what a compromised reader can do; it does not isolate it.
 * Denied: the network, every write, reading file contents under `/Users`, `/Volumes`, and the temporary folders,
 * forking, and running any program but the reader (`READER`). Still allowed: reading file contents anywhere else (such
 * as `/etc`, `/Library`, `/Applications`, or a home folder outside `/Users`), reading any file's metadata and listing
 * any folder, and talking to the system services macOS offers every process (Mach and XPC). A default-deny profile is
 * not used: PDFKit reads system files and services that change across macOS versions, and a missed one crashes the
 * child.
 */
export const PDF_SANDBOX_PROFILE = [
  "(version 1)",
  "(allow default)",
  "(deny network*)",
  "(deny file-write*)",
  '(deny file-read-data (subpath "/Users") (subpath "/Volumes") (subpath "/private/tmp") (subpath "/private/var/folders"))',
  "(deny process-fork)",
  '(deny process-exec* (require-not (literal (param "READER"))))',
].join("\n");

/**
 * The JavaScript for Automation script the child runs: the PDF from stdin, one JSON object to stdout. `locked`: a
 * password is needed; `malformed`: PDFKit could not open it, or could not give one of its pages (a page that holds no
 * text still comes, with an empty string); `ok`: the page count and the raw text of the first pages,
 * in order, which stop at `MAX_PDF_PAGES` pages or once their characters reach `MAX_CHILD_CHARS`. `cut`: the last page
 * sent was clipped there, so it is not whole. The child counts raw characters (UTF-16 units, the same in `NSString` and
 * JavaScript), before `pagedText` cleans them. Each page's `string` is asked for once, and clipped on the native side
 * before it becomes a JavaScript string, so the bridge never copies more than the room left.
 *
 * [!]: That bounds the bridge and the output, not PDFKit: `page.string` builds the whole page's text natively before
 * the clip, and nothing caps the child's memory. macOS ignores memory limits on a process (`setrlimit` refuses
 * `RLIMIT_AS`, `RLIMIT_DATA`, and `RLIMIT_RSS` with `EINVAL` on macOS 27.3), so a hostile page within `MAX_PDF_BYTES`
 * can still make PDFKit allocate a lot until `PDF_TIMEOUT_MS` kills the child.
 */
const READER_SCRIPT = [
  'ObjC.import("Foundation");',
  'ObjC.import("PDFKit");',
  "function emit(value) {",
  "  const data = $(JSON.stringify(value)).dataUsingEncoding($.NSUTF8StringEncoding);",
  "  $.NSFileHandle.fileHandleWithStandardOutput.writeData(data);",
  "}",
  "function run() {",
  "  const doc = $.PDFDocument.alloc.initWithData($.NSFileHandle.fileHandleWithStandardInput.readDataToEndOfFile);",
  '  if (doc.isNil()) return emit({ status: "malformed" });',
  '  if (doc.isLocked) return emit({ status: "locked" });',
  "  const pageCount = Number(doc.pageCount);",
  `  const last = Math.min(pageCount, ${MAX_PDF_PAGES});`,
  `  let room = ${MAX_CHILD_CHARS};`,
  "  let cut = false;",
  "  const pages = [];",
  "  for (let index = 0; index < last && room > 0; index++) {",
  "    const page = doc.pageAtIndex(index);",
  '    if (page.isNil()) return emit({ status: "malformed" });',
  "    const string = page.string;",
  "    const length = string.isNil() ? 0 : Number(string.length);",
  '    const kept = length === 0 ? "" : string.substringToIndex(Math.min(length, room)).js;',
  "    cut = kept.length < length;",
  "    pages.push(kept);",
  "    room -= kept.length;",
  "  }",
  '  emit({ status: "ok", pageCount, pages, cut });',
  "}",
].join("\n");

/** What the child reported, once its output is checked. */
type ReaderOutput =
  | { status: "locked" }
  | { status: "malformed" }
  | { status: "ok"; pageCount: number; pages: string[]; cut: boolean };

/** How the child ended: its stdout, or why it gave none to read. */
type ChildEnd = { stdout: Buffer } | { cause: string };

/**
 * Loads a PDF's bytes: `tooLarge` past `MAX_PDF_BYTES`, `halted` when it stopped because `halted()` said so. It asks
 * before each chunk it reads; a read already given to the system cannot be taken back, so it ends on its own.
 */
export type PdfLoad = (halted: () => boolean) => Promise<Uint8Array | "tooLarge" | "halted">;

/**
 * The selectable text of a PDF, with its page lines (`pagedText`). `load` runs only once the read holds one of the
 * `MAX_ACTIVE_PDF_READS` slots, so the bytes of waiting reads are never in memory, and it is halted between chunks once
 * `signal` (Stop) aborts or the read's deadline (`timeoutMs` from the slot) passes. `signal` also ends a wait for a
 * slot and kills a running child. The slot is held until `load` settles, even when halted: a read still in flight
 * keeps its place in the bound. Never rejects but for a rejection of `load`. Fails closed: when `sandbox-exec` is
 * missing or cannot apply the profile, the child never runs outside it.
 */
export async function readPdfText(load: PdfLoad, signal: AbortSignal, env: PdfEnv = {}): Promise<PdfText> {
  const slot = await takeSlot(signal);
  if (slot === "stopped") return { status: "failed", cause: STOPPED };
  if (slot === "busy") {
    const cause = `too many PDF files are being read at once (at most ${MAX_ACTIVE_PDF_READS + MAX_WAITING_PDF_READS}); read fewer together`;
    return { status: "failed", cause };
  }
  try {
    const timeoutMs = env.timeoutMs ?? PDF_TIMEOUT_MS;
    const deadline = Date.now() + timeoutMs;
    const late = `reading the PDF took over ${timeoutMs / 1000} seconds`;
    const bytes = await load(() => signal.aborted || Date.now() >= deadline);
    if (signal.aborted) return { status: "failed", cause: STOPPED };
    if (bytes === "halted" || Date.now() >= deadline) return { status: "failed", cause: late };
    if (bytes === "tooLarge") {
      return { status: "failed", cause: `the PDF is larger than ${MAX_PDF_BYTES / 1024 / 1024} MiB` };
    }
    return await extract(bytes, signal, { ...env, timeoutMs: deadline - Date.now() }, late);
  } finally {
    releaseSlot();
  }
}

const STOPPED = "the PDF read was stopped";

/** Reads holding a slot, and the grants of those waiting for one, first come first served. */
let activeReads = 0;
const waitingReads: (() => void)[] = [];

/** A slot for one PDF read: at once when one is free, after a wait when the queue has room, never once `signal` aborts. */
function takeSlot(signal: AbortSignal): Promise<"ok" | "busy" | "stopped"> {
  if (signal.aborted) return Promise.resolve("stopped");
  if (activeReads < MAX_ACTIVE_PDF_READS) {
    activeReads += 1;
    return Promise.resolve("ok");
  }
  if (waitingReads.length >= MAX_WAITING_PDF_READS) return Promise.resolve("busy");
  return new Promise((resolve) => {
    // [>]: Both run synchronously, the grant from `releaseSlot`, so a slot is never handed to a read that left.
    const grant = () => {
      signal.removeEventListener("abort", leave);
      resolve("ok");
    };
    const leave = () => {
      const index = waitingReads.indexOf(grant);
      if (index !== -1) waitingReads.splice(index, 1);
      resolve("stopped");
    };
    waitingReads.push(grant);
    signal.addEventListener("abort", leave, { once: true });
  });
}

/** Give the slot to the first waiting read, or free it. */
function releaseSlot(): void {
  const next = waitingReads.shift();
  if (next) next();
  else activeReads -= 1;
}

/** The text of the PDF in `bytes`, once its read holds a slot; `late`: the cause once `env.timeoutMs` runs out. */
async function extract(bytes: Uint8Array, signal: AbortSignal, env: PdfEnv, late: string): Promise<PdfText> {
  const ended = await runReader(bytes, signal, env, late);
  if ("cause" in ended) return { status: "failed", cause: ended.cause };
  const output = parseReaderOutput(ended.stdout);
  if (output === undefined) return { status: "failed", cause: "the PDF reader gave an unexpected answer" };
  switch (output.status) {
    case "locked":
      return { status: "failed", cause: "the PDF is encrypted and needs a password" };
    case "malformed":
      return { status: "failed", cause: "the PDF is damaged or not a PDF" };
    case "ok":
      return pagedText(output.pageCount, output.pages, output.cut);
  }
}

/**
 * Run the reader on `bytes` under its sandbox, its output bounded, killed when `signal` aborts or after
 * `env.timeoutMs` with cause `late`. Never rejects. A failure's cause is stable and generic: the child's error output
 * may hold system details, so it is logged, never given to the model.
 */
function runReader(bytes: Uint8Array, signal: AbortSignal, env: PdfEnv, late: string): Promise<ChildEnd> {
  const reader = env.osascript ?? OSASCRIPT;
  const args = ["-p", PDF_SANDBOX_PROFILE, "-D", `READER=${reader}`, reader, "-l", "JavaScript", "-e", READER_SCRIPT];
  const timeoutMs = Math.max(env.timeoutMs ?? PDF_TIMEOUT_MS, 0);
  if (signal.aborted) return Promise.resolve({ cause: STOPPED });
  return new Promise((resolve) => {
    const stdout: Buffer[] = [];
    let stdoutBytes = 0;
    let stderr = "";
    let failure: string | undefined;
    let settled = false;
    const settle = (end: ChildEnd) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal.removeEventListener("abort", onAbort);
      resolve(end);
    };
    // [>]: No inherited environment and `/` as the working folder: the child needs neither, and keys stay out of it.
    const child = spawn(env.sandboxExec ?? SANDBOX_EXEC, args, { cwd: "/", env: {}, stdio: ["pipe", "pipe", "pipe"] });
    const kill = (cause: string) => {
      failure ??= cause;
      child.kill("SIGKILL");
    };
    const onAbort = () => kill(STOPPED);
    signal.addEventListener("abort", onAbort, { once: true });
    const timer = setTimeout(() => kill(late), timeoutMs);
    child.stdout.on("data", (chunk: Buffer) => {
      stdoutBytes += chunk.length;
      if (stdoutBytes > MAX_CHILD_OUTPUT_BYTES) kill("the PDF reader gave more text than a read keeps");
      else stdout.push(chunk);
    });
    child.stderr.on("data", (chunk: Buffer) => {
      if (stderr.length < MAX_STDERR_CHARS) stderr += chunk.toString("utf8");
    });
    // [>]: A child that exits before it has read its input breaks the pipe; its exit says why.
    child.stdin.on("error", () => {});
    // [>]: A spawn failure may come without a `close`, so it settles on its own.
    child.on("error", (error) => {
      kill(`the PDF reader could not start (${errorCode(error)})`);
      settle({ cause: failure ?? "the PDF reader could not start" });
    });
    child.on("close", (code, exitSignal) => {
      if (failure !== undefined) return settle({ cause: failure });
      if (code === 0) return settle({ stdout: Buffer.concat(stdout) });
      const how = code === null ? `signal ${exitSignal}` : `exit code ${code}`;
      const said = stderr.trim().slice(0, MAX_STDERR_CHARS);
      if (said !== "") console.error(`broke-code: the PDF reader failed (${how}):`, said);
      settle({ cause: `the PDF reader failed (${how})` });
    });
    child.stdin.end(bytes);
  });
}

/**
 * The child's stdout as a `ReaderOutput`, or `undefined` when it is not one: never trusted as given. An `ok` answer
 * must be one the script can give: at most `MAX_PDF_PAGES` pages and no more than the PDF has, at most
 * `MAX_CHILD_CHARS` characters, and a stop before the last page to read, or a clipped page, only once those
 * characters are spent.
 */
function parseReaderOutput(stdout: Buffer): ReaderOutput | undefined {
  let value: unknown;
  try {
    value = JSON.parse(stdout.toString("utf8"));
  } catch {
    return undefined;
  }
  const output = value as { status?: unknown; pageCount?: unknown; pages?: unknown; cut?: unknown } | null;
  if (output?.status === "locked") return { status: "locked" };
  if (output?.status === "malformed") return { status: "malformed" };
  const { pageCount, pages, cut } = output ?? {};
  if (output?.status !== "ok" || typeof pageCount !== "number" || !Number.isSafeInteger(pageCount) || pageCount < 0) {
    return undefined;
  }
  if (typeof cut !== "boolean" || !Array.isArray(pages) || !pages.every((page) => typeof page === "string")) {
    return undefined;
  }
  const texts = pages as string[];
  const chars = texts.reduce((sum, page) => sum + page.length, 0);
  const toRead = Math.min(pageCount, MAX_PDF_PAGES);
  const spent = chars === MAX_CHILD_CHARS;
  if (texts.length > toRead || chars > MAX_CHILD_CHARS) return undefined;
  if ((cut || texts.length < toRead) && !spent) return undefined;
  if (cut && texts.length === 0) return undefined;
  return { status: "ok", pageCount, pages: texts, cut };
}

/**
 * The text a PDF read gives for the first `pages` of a `pageCount`-page PDF, the last one clipped by the reader when
 * `cut`: per page, a `[page N of T]` line then its text, or `[page N of T: no selectable text]`, pages apart by an
 * empty line, text and cut note together under `MAX_PDF_TEXT_BYTES`. When any page is not shown whole (not read,
 * clipped by the reader, or cut by the byte cap), `cutNote` names those pages; the page the cap falls in shows up to
 * it, or not at all when its page line would not fit whole with a non-blank character after it, and a clipped page
 * whose read part holds no text is left out. A PDF read whole with no selectable character is `noSelectableText`; a
 * read that stopped before the end with none is `failed`, its cause saying only the part read has none. Line breaks
 * are `\n`, and control characters other than tab and line break, and unpaired surrogates, are dropped.
 */
export function pagedText(pageCount: number, pages: readonly string[], cut: boolean): PdfText {
  const texts = pages.map(cleanPageText);
  const readWhole = !cut && pages.length === pageCount;
  if (texts.every((text) => text === "")) {
    if (readWhole) return { status: "noSelectableText" };
    // [>]: The last page read may be clipped, so this names no page range as wholly textless.
    const cause = `the part of the PDF read before the read stopped, up to page ${pages.length} of ${pageCount}, has no selectable text; a read keeps at most ${MAX_PDF_PAGES} pages and 1 MiB of text, and the rest was not read`;
    return { status: "failed", cause };
  }
  const encoder = new TextEncoder();
  const budget = MAX_PDF_TEXT_BYTES - NOTE_BYTES;
  const chunks: string[] = [];
  let used = 0;
  let whole = 0;
  for (const [index, text] of texts.entries()) {
    const clipped = cut && index === texts.length - 1;
    if (clipped && text === "") break;
    const head = `${index === 0 ? "" : "\n"}[page ${index + 1} of ${pageCount}${text === "" ? ": no selectable text" : ""}]\n`;
    const body = text === "" ? "" : `${text}\n`;
    const size = encoder.encode(head + body).length;
    if (used + size > budget) {
      // [!]: The page line goes whole or not at all, with some of the page's selectable text after it: a split one,
      // or one followed by nothing or by blanks alone, would read as a page of its own.
      const room = budget - used - encoder.encode(head).length;
      const kept = cutBetweenCharacters(body, room);
      if (/\S/.test(kept)) chunks.push(head + kept);
      break;
    }
    chunks.push(head + body);
    used += size;
    if (!clipped) whole += 1;
  }
  const text = chunks.join("");
  if (whole === pageCount) return { status: "ok", text };
  const first = whole + 1;
  const missing = first === pageCount ? `page ${first}` : `pages ${first}-${pageCount}`;
  const cutNote = `[PDF text cut: ${missing} of ${pageCount} not shown in full; a PDF read keeps at most 1 MiB of text and ${MAX_PDF_PAGES} pages]`;
  return { status: "ok", text, cutNote };
}

/**
 * `text` with `\n` line breaks, no control character but tab and line break, no unpaired surrogate (a clip can split
 * a pair), and no blank lines at either end.
 */
function cleanPageText(text: string): string {
  return (
    text
      .replace(/\r\n?/g, "\n")
      // biome-ignore lint/suspicious/noControlCharactersInRegex: dropping control characters is the point.
      .replace(/[\u0000-\u0008\u000b-\u001f\u007f]/g, "")
      .replace(/[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/g, "")
      .replace(/^\s*\n/, "")
      .trimEnd()
  );
}

/** The first `max` UTF-8 bytes of `text`, cut between characters; none when `max` is 0 or less. */
function cutBetweenCharacters(text: string, max: number): string {
  const buffer = new Uint8Array(Math.max(max, 0));
  return text.slice(0, new TextEncoder().encodeInto(text, buffer).read);
}

/** A spawn error's code, such as `ENOENT`: stable, with no path or system detail. */
function errorCode(error: unknown): string {
  const code = (error as { code?: unknown } | null)?.code;
  return typeof code === "string" && /^[A-Z0-9_]+$/.test(code) ? code : "unknown error";
}
