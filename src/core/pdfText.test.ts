import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { chmod, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SANDBOX_EXEC } from "./fullAccess";
import { lockedPdf, pdfBytes } from "./pdfFixture";
import {
  MAX_ACTIVE_PDF_READS,
  MAX_PDF_PAGES,
  MAX_PDF_TEXT_BYTES,
  MAX_WAITING_PDF_READS,
  PDF_SANDBOX_PROFILE,
  type PdfEnv,
  type PdfText,
  pagedText,
  readPdfText,
} from "./pdfText";

// [!]: The extraction tests run `osascript` under `sandbox-exec`, so they fail inside a harness that is itself
// sandboxed (exit code 71), as the script tests do.

let base: string;

/** The end of every cut note. */
const NOTE = "a PDF read keeps at most 1 MiB of text and 2000 pages]";

/** The text of the PDF in `bytes`, read with no Stop. */
function readBytes(bytes: Uint8Array, env: PdfEnv = {}): Promise<PdfText> {
  return readPdfText(async () => bytes, new AbortController().signal, env);
}

/** An executable shell script at `name` under the test folder, run in place of `sandbox-exec`. */
async function fakeSandbox(name: string, body: string): Promise<string> {
  const path = join(base, name);
  await writeFile(path, `#!/bin/sh\n${body}\n`);
  await chmod(path, 0o755);
  // [>]: A first run, so the timed tests never count the system's first look at a new executable.
  spawnSync(path, ["warm"], { timeout: 1 });
  return path;
}

beforeAll(async () => {
  base = await mkdtemp(join(tmpdir(), "broke-code-pdf-"));
});
afterAll(async () => {
  await rm(base, { recursive: true, force: true });
});

describe("pagedText", () => {
  test("puts each page under its [page N of T] line, pages apart by an empty line", () => {
    expect(pagedText(2, ["First\nline two", "Second"], false)).toEqual({
      status: "ok",
      text: "[page 1 of 2]\nFirst\nline two\n\n[page 2 of 2]\nSecond\n",
    });
  });

  test("marks a page with no selectable text, and keeps the other pages' numbers", () => {
    expect(pagedText(3, ["One", " \n\t", "Three"], false)).toEqual({
      status: "ok",
      text: "[page 1 of 3]\nOne\n\n[page 2 of 3: no selectable text]\n\n[page 3 of 3]\nThree\n",
    });
  });

  test("says a PDF read whole whose pages hold no selectable text, or that has no page, has none", () => {
    expect(pagedText(2, ["", "  \n"], false)).toEqual({ status: "noSelectableText" });
    expect(pagedText(0, [], false)).toEqual({ status: "noSelectableText" });
  });

  test("turns \\r\\n and \\r into \\n and drops control characters but tab and line break", () => {
    expect(pagedText(1, ["\r\na\u0000b\r\nc\rd\te\u001b\u007f"], false)).toEqual({
      status: "ok",
      text: "[page 1 of 1]\nab\nc\nd\te\n",
    });
  });

  test("names the pages past the page cap in a cut note kept out of the text, whose lines stay the pages' own", () => {
    const pages = Array.from({ length: MAX_PDF_PAGES }, (_, index) => `p${index + 1}`);
    const read = pagedText(MAX_PDF_PAGES + 5, pages, false);
    expect(read).toMatchObject({
      status: "ok",
      cutNote: `[PDF text cut: pages ${MAX_PDF_PAGES + 1}-${MAX_PDF_PAGES + 5} of ${MAX_PDF_PAGES + 5} not shown in full; ${NOTE}`,
    });
    const text = read.status === "ok" ? read.text : "";
    expect(text.startsWith(`[page 1 of ${MAX_PDF_PAGES + 5}]\np1\n`)).toBe(true);
    expect(text.endsWith(`[page ${MAX_PDF_PAGES} of ${MAX_PDF_PAGES + 5}]\np${MAX_PDF_PAGES}\n`)).toBe(true);
    expect(text).not.toContain("PDF text cut");
  });

  test("cuts at 1 MiB inside the page it falls in, between characters, in a few lines, and names that page on", () => {
    const page = `${"é".repeat(300_000)}\n`;
    const read = pagedText(4, [page, page, page, page], false);
    const text = read.status === "ok" ? read.text : "";
    const cutNote = read.status === "ok" ? (read.cutNote ?? "") : "";
    expect(Buffer.byteLength(text) + Buffer.byteLength(cutNote) + 1).toBeLessThanOrEqual(MAX_PDF_TEXT_BYTES);
    expect(text.split("\n").length).toBeLessThan(10);
    expect(text.startsWith("[page 1 of 4]\n")).toBe(true);
    expect(text).toContain("[page 2 of 4]");
    expect(text).not.toContain("\uFFFD");
    expect(cutNote).toBe(`[PDF text cut: pages 2-4 of 4 not shown in full; ${NOTE}`);
    expect(text.endsWith("é")).toBe(true);
  });

  test("names a single last page alone when it is the one cut", () => {
    expect(pagedText(2, ["short", "x".repeat(MAX_PDF_TEXT_BYTES)], false)).toMatchObject({
      cutNote: `[PDF text cut: page 2 of 2 not shown in full; ${NOTE}`,
    });
  });

  describe("at the byte cap's edge", () => {
    /** Room under the cap for the text: the cap less what the cut note keeps. */
    const budget = MAX_PDF_TEXT_BYTES - 256;
    /** Page 1's text, sized so its page line, text, and line break end `left` bytes before the budget. */
    const firstPage = (left: number) => "a".repeat(budget - left - "[page 1 of 3]\n".length - 1);
    const pageTwoLine = "\n[page 2 of 3]\n";

    test("never splits a page line the cap falls in, leaving that page out whole", () => {
      for (const left of [1, pageTwoLine.length - 1]) {
        const first = firstPage(left);
        expect(pagedText(3, [first, "bbb", "ccc"], false)).toEqual({
          status: "ok",
          text: `[page 1 of 3]\n${first}\n`,
          cutNote: `[PDF text cut: pages 2-3 of 3 not shown in full; ${NOTE}`,
        });
      }
    });

    test("leaves out a page whose line fits with no room for its text, and keeps one that fits with some", () => {
      const exact = firstPage(pageTwoLine.length);
      expect(pagedText(3, [exact, "bbb", "ccc"], false)).toMatchObject({ text: `[page 1 of 3]\n${exact}\n` });
      const roomy = firstPage(pageTwoLine.length + 1);
      expect(pagedText(3, [roomy, "bbb", "ccc"], false)).toEqual({
        status: "ok",
        text: `[page 1 of 3]\n${roomy}\n${pageTwoLine}b`,
        cutNote: `[PDF text cut: pages 2-3 of 3 not shown in full; ${NOTE}`,
      });
    });

    test("leaves out a page the cap cuts inside its leading blanks, and keeps it from its first character", () => {
      const first = firstPage(pageTwoLine.length + 3);
      expect(pagedText(3, [first, "   bbb", "ccc"], false)).toEqual({
        status: "ok",
        text: `[page 1 of 3]\n${first}\n`,
        cutNote: `[PDF text cut: pages 2-3 of 3 not shown in full; ${NOTE}`,
      });
      const roomy = firstPage(pageTwoLine.length + 4);
      expect(pagedText(3, [roomy, "   bbb", "ccc"], false)).toMatchObject({
        text: `[page 1 of 3]\n${roomy}\n${pageTwoLine}   b`,
      });
    });
  });

  test("names a page the reader clipped even when its cleaned prefix fits under the cap", () => {
    // [>]: The reader clips raw text; cleaning drops the trailing blanks, so the text alone looks whole.
    expect(pagedText(1, [`Abstract${" ".repeat(50)}\r`], true)).toEqual({
      status: "ok",
      text: "[page 1 of 1]\nAbstract\n",
      cutNote: `[PDF text cut: page 1 of 1 not shown in full; ${NOTE}`,
    });
  });

  test("leaves out a clipped page whose read part holds no text, and drops a pair the clip split", () => {
    expect(pagedText(3, ["One \ud83d", "\r\n \u0000\t"], true)).toEqual({
      status: "ok",
      text: "[page 1 of 3]\nOne\n",
      cutNote: `[PDF text cut: pages 2-3 of 3 not shown in full; ${NOTE}`,
    });
  });

  test("says only the part read has no text when the pages left unread may have some", () => {
    const blank = Array.from({ length: MAX_PDF_PAGES }, () => "");
    expect(pagedText(MAX_PDF_PAGES + 500, blank, false)).toEqual({
      status: "failed",
      cause: `the part of the PDF read before the read stopped, up to page ${MAX_PDF_PAGES} of ${MAX_PDF_PAGES + 500}, has no selectable text; a read keeps at most 2000 pages and 1 MiB of text, and the rest was not read`,
    });
  });

  test("never calls a page textless when the reader clipped it inside a blank prefix", () => {
    // [>]: The one page's text may start past the clip, so neither the page nor the PDF is known to have none.
    expect(pagedText(1, [" ".repeat(20)], true)).toEqual({
      status: "failed",
      cause:
        "the part of the PDF read before the read stopped, up to page 1 of 1, has no selectable text; a read keeps at most 2000 pages and 1 MiB of text, and the rest was not read",
    });
  });
});

describe("readPdfText", () => {
  test("reads a two-page PDF's text through PDFKit, page by page", async () => {
    const pdf = pdfBytes([["Hello page one", "Second line"], ["Page two text"]]);
    expect(await readBytes(pdf)).toEqual({
      status: "ok",
      text: "[page 1 of 2]\nHello page one\nSecond line\n\n[page 2 of 2]\nPage two text\n",
    });
  });

  test("names first the pages a PDF's text runs past 1 MiB on, the reader's clip passing its checks", async () => {
    const page = Array.from({ length: 50 }, () => "i".repeat(80));
    const read = await readBytes(pdfBytes([...Array.from({ length: 300 }, () => page), ["tail"]]));
    expect(read.status).toBe("ok");
    const text = read.status === "ok" ? read.text : "";
    expect(read.status === "ok" ? read.cutNote : "").toMatch(
      /^\[PDF text cut: pages \d+-301 of 301 not shown in full; /,
    );
    expect(text.startsWith("[page 1 of 301]\n")).toBe(true);
    expect(Buffer.byteLength(text)).toBeLessThanOrEqual(MAX_PDF_TEXT_BYTES);
    expect(text).not.toContain("tail");
  });

  test("reports a PDF without text, such as a scan, as having no selectable text", async () => {
    expect(await readBytes(pdfBytes([[], []]))).toEqual({ status: "noSelectableText" });
  });

  test("reports damaged bytes and non-PDF bytes as damaged", async () => {
    const damaged: PdfText = { status: "failed", cause: "the PDF is damaged or not a PDF" };
    expect(await readBytes(Buffer.from("%PDF-1.4\ngarbage\n"))).toEqual(damaged);
    expect(await readBytes(Buffer.from("plain text\n"))).toEqual(damaged);
    expect(await readBytes(new Uint8Array())).toEqual(damaged);
  });

  test("reports a password-protected PDF as encrypted, reading nothing", async () => {
    const locked = lockedPdf(pdfBytes([["Secret text"]]));
    expect(await readBytes(locked)).toEqual({
      status: "failed",
      cause: "the PDF is encrypted and needs a password",
    });
  });

  test("kills a reader that runs past its time, and says so", async () => {
    const slow = await fakeSandbox("slow-sandbox-exec", "exec sleep 30");
    const started = Date.now();
    expect(await readBytes(pdfBytes([["x"]]), { sandboxExec: slow, timeoutMs: 300 })).toEqual({
      status: "failed",
      cause: "reading the PDF took over 0.3 seconds",
    });
    expect(Date.now() - started).toBeLessThan(5000);
  });

  test("fails closed when sandbox-exec is missing or cannot apply the profile, its own words kept from the model", async () => {
    expect(await readBytes(pdfBytes([["x"]]), { sandboxExec: "/nonexistent/sandbox-exec" })).toEqual({
      status: "failed",
      cause: "the PDF reader could not start (ENOENT)",
    });
    const refusing = await fakeSandbox(
      "refusing-sandbox-exec",
      "echo 'sandbox-exec: /Users/someone/secret: Operation not permitted' >&2\nexit 71",
    );
    expect(await readBytes(pdfBytes([["x"]]), { sandboxExec: refusing })).toEqual({
      status: "failed",
      cause: "the PDF reader failed (exit code 71)",
    });
  });

  test("refuses an answer that is not the reader's shape or that the reader could not give", async () => {
    const full = "x".repeat(MAX_PDF_TEXT_BYTES + 1);
    const answers = {
      "not text": { status: "ok", pageCount: 1, pages: [1], cut: false },
      "no cut flag": { status: "ok", pageCount: 1, pages: ["a"] },
      "more pages than the PDF": { status: "ok", pageCount: 1, pages: ["a", "b"], cut: false },
      "past the page cap": {
        status: "ok",
        pageCount: MAX_PDF_PAGES + 1,
        pages: Array(MAX_PDF_PAGES + 1).fill("a"),
        cut: false,
      },
      "a stop with room left": { status: "ok", pageCount: 3, pages: ["a"], cut: false },
      "a clip with room left": { status: "ok", pageCount: 1, pages: ["a"], cut: true },
      "a clip of no page": { status: "ok", pageCount: 0, pages: [], cut: true },
      "more text than the cap": { status: "ok", pageCount: 1, pages: [`${full}x`], cut: true },
      "a negative page count": { status: "ok", pageCount: -1, pages: [], cut: false },
    };
    for (const [name, answer] of Object.entries(answers)) {
      const slug = name.replaceAll(" ", "-");
      const file = join(base, `${slug}.json`);
      await writeFile(file, JSON.stringify(answer));
      const liar = await fakeSandbox(`liar-${slug}`, `cat >/dev/null\ncat '${file}'`);
      expect([name, await readBytes(pdfBytes([["x"]]), { sandboxExec: liar })]).toEqual([
        name,
        { status: "failed", cause: "the PDF reader gave an unexpected answer" },
      ]);
    }
    // [>]: A clip once the characters are spent is what the reader gives for a long page: a cut page, not a lie.
    const honest = join(base, "honest.json");
    await writeFile(honest, JSON.stringify({ status: "ok", pageCount: 2, pages: [full], cut: true }));
    const reader = await fakeSandbox("honest-sandbox-exec", `cat >/dev/null\ncat '${honest}'`);
    const read = await readBytes(pdfBytes([["x"]]), { sandboxExec: reader });
    expect(read).toMatchObject({ cutNote: `[PDF text cut: pages 1-2 of 2 not shown in full; ${NOTE}` });
  });
});

describe("readPdfText across simultaneous reads", () => {
  test("reads several PDFs at once, each its own text", async () => {
    const reads = await Promise.all([1, 2, 3, 4, 5].map((n) => readBytes(pdfBytes([[`Document ${n}`]]))));
    expect(reads).toEqual([1, 2, 3, 4, 5].map((n) => ({ status: "ok", text: `[page 1 of 1]\nDocument ${n}\n` })));
  });

  test("loads bytes only for the reads holding a slot, refuses past the queue, and Stop ends waiting and running reads", async () => {
    const slow = await fakeSandbox("slow-concurrent-sandbox-exec", "exec sleep 30");
    const stop = new AbortController();
    let loads = 0;
    const load = async () => {
      loads += 1;
      return pdfBytes([["x"]]);
    };
    const started = Date.now();
    const reads = Array.from({ length: MAX_ACTIVE_PDF_READS + MAX_WAITING_PDF_READS }, () =>
      readPdfText(load, stop.signal, { sandboxExec: slow }),
    );
    expect(await readPdfText(load, stop.signal, { sandboxExec: slow })).toEqual({
      status: "failed",
      cause: `too many PDF files are being read at once (at most ${MAX_ACTIVE_PDF_READS + MAX_WAITING_PDF_READS}); read fewer together`,
    });
    await Bun.sleep(50);
    expect(loads).toBe(MAX_ACTIVE_PDF_READS);
    stop.abort();
    const ended = await Promise.all(reads);
    expect(ended).toEqual(reads.map(() => ({ status: "failed", cause: "the PDF read was stopped" })));
    expect(loads).toBe(MAX_ACTIVE_PDF_READS);
    expect(Date.now() - started).toBeLessThan(5000);
    // [>]: Every slot is free again.
    const after = await Promise.all(
      Array.from({ length: MAX_ACTIVE_PDF_READS + 1 }, () => readBytes(pdfBytes([["Again"]]))),
    );
    expect(after.every((read) => read.status === "ok")).toBe(true);
  });
});

describe("readPdfText while it loads the bytes", () => {
  /** A load that reports each `halted()` answer and waits for `step` between its chunks, `chunks` of them. */
  function steppedLoad(chunks: number, step: () => Promise<void>) {
    const asked: boolean[] = [];
    let settled = false;
    const load = async (halted: () => boolean) => {
      try {
        for (let chunk = 0; chunk < chunks; chunk++) {
          const stop = halted();
          asked.push(stop);
          if (stop) return "halted" as const;
          await step();
        }
        return pdfBytes([["Loaded"]]);
      } finally {
        settled = true;
      }
    };
    return { load, asked, settled: () => settled };
  }

  test("Stop halts a load at its next chunk, the child never running", async () => {
    const stop = new AbortController();
    let release = () => {};
    const { load, asked } = steppedLoad(3, () => new Promise<void>((resolve) => (release = resolve)));
    const read = readPdfText(load, stop.signal, { sandboxExec: "/nonexistent/sandbox-exec" });
    await Bun.sleep(10);
    stop.abort();
    release();
    expect(await read).toEqual({ status: "failed", cause: "the PDF read was stopped" });
    expect(asked).toEqual([false, true]);
  });

  test("the read's one deadline halts a slow load, and runs the child only in the time left", async () => {
    const { load, asked } = steppedLoad(100, () => Bun.sleep(20));
    const started = Date.now();
    expect(await readPdfText(load, new AbortController().signal, { timeoutMs: 100 })).toEqual({
      status: "failed",
      cause: "reading the PDF took over 0.1 seconds",
    });
    expect(asked.at(-1)).toBe(true);
    expect(Date.now() - started).toBeLessThan(1000);
    const slow = await fakeSandbox("deadline-sandbox-exec", "exec sleep 30");
    const late = steppedLoad(2, () => Bun.sleep(60));
    const begun = Date.now();
    expect(await readPdfText(late.load, new AbortController().signal, { sandboxExec: slow, timeoutMs: 300 })).toEqual({
      status: "failed",
      cause: "reading the PDF took over 0.3 seconds",
    });
    expect(Date.now() - begun).toBeLessThan(1000);
  });

  test("keeps the slot of a stopped read until its load settles, so the bound counts a read still in flight", async () => {
    const stop = new AbortController();
    const gates: (() => void)[] = [];
    const loads = Array.from({ length: MAX_ACTIVE_PDF_READS }, () =>
      steppedLoad(1, () => new Promise<void>((resolve) => gates.push(resolve))),
    );
    const reads = loads.map(({ load }) => readPdfText(load, stop.signal));
    await Bun.sleep(10);
    stop.abort();
    // [>]: Every load still has a read in flight: a new read waits rather than loading next to them.
    let loaded = false;
    const next = readPdfText(async () => {
      loaded = true;
      return pdfBytes([["Next"]]);
    }, new AbortController().signal);
    await Bun.sleep(20);
    expect(loaded).toBe(false);
    for (const open of gates) open();
    expect(await Promise.all(reads)).toEqual(
      reads.map(() => ({ status: "failed", cause: "the PDF read was stopped" })),
    );
    expect(loads.every(({ settled }) => settled())).toBe(true);
    expect(await next).toEqual({ status: "ok", text: "[page 1 of 1]\nNext\n" });
    expect(loaded).toBe(true);
  });
});

describe("PDF_SANDBOX_PROFILE", () => {
  /** What a JavaScript for Automation probe reports when run as the reader runs, under the profile. */
  function probe(source: string): string {
    const args = ["-p", PDF_SANDBOX_PROFILE, "-D", "READER=/usr/bin/osascript"];
    const run = spawnSync(SANDBOX_EXEC, [...args, "/usr/bin/osascript", "-l", "JavaScript", "-e", source], {
      cwd: "/",
      env: {},
      encoding: "utf8",
    });
    return run.stdout.trim();
  }

  // [!]: Default-allow: files outside the denied folders, such as `/etc`, stay readable, as its comment says.
  test("denies the reader reading user files, writing, reaching the network, and running a program", async () => {
    const secret = join(base, "secret.txt");
    await writeFile(secret, "secret");
    const source = [
      'ObjC.import("Foundation");',
      "function canRead(path) { return !$.NSData.dataWithContentsOfFile(path).isNil(); }",
      "function run() {",
      '  const wrote = $("x").writeToFileAtomicallyEncodingError(' +
        JSON.stringify(join(base, "w.txt")) +
        ", true, 4, null);",
      '  const net = !$.NSData.dataWithContentsOfURL($.NSURL.URLWithString("https://example.com")).isNil();',
      "  const app = Application.currentApplication(); app.includeStandardAdditions = true;",
      '  let ran = true; try { app.doShellScript("true"); } catch (error) { ran = false; }',
      `  return JSON.stringify({ tmp: canRead(${JSON.stringify(secret)}), system: canRead("/System/Library/CoreServices/SystemVersion.plist"), etc: canRead("/private/etc/hosts"), wrote, net, ran });`,
      "}",
    ].join("\n");
    expect(JSON.parse(probe(source))).toEqual({
      tmp: false,
      system: true,
      etc: true,
      wrote: false,
      net: false,
      ran: false,
    });
  });
});
