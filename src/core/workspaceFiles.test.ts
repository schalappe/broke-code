import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import {
  chmod,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  realpath,
  rename,
  rm,
  stat,
  symlink,
  unlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { pdfBytes } from "./pdfFixture";
import {
  compareNames,
  isPdfPath,
  locateWriteTarget,
  readFileOutsideWorkspace,
  readWorkspaceEntry,
  readWorkspaceEntryAt,
  removeWorkspaceFile,
  truncateLines,
  unwritableText,
  type WorkspaceRoot,
  writeWorkspaceFile,
} from "./workspaceFiles";

// [>]: `tmpdir()` sits under /var, a symlink to /private/var on macOS: every root here has a real path that differs
// from its path, as a workspace opened through a symlink would.
let base: string;
let app: WorkspaceRoot;

/** A path under the workspace folder as the write reports it: symlinks resolved (`/private/var` on macOS). */
async function realIn(...parts: string[]): Promise<string> {
  return join(await realpath(app.path), ...parts);
}
let lib: WorkspaceRoot;

beforeAll(async () => {
  base = await mkdtemp(join(tmpdir(), "broke-code-files-"));
  app = { name: "app", path: join(base, "app") };
  lib = { name: "lib", path: join(base, "lib") };
  await mkdir(join(app.path, "src", "core"), { recursive: true });
  await mkdir(join(app.path, "docs"));
  await mkdir(lib.path);
  await writeFile(join(base, "outside.txt"), "secret\n");
  await writeFile(join(app.path, "src", "main.ts"), "export {};\n");
  await writeFile(join(app.path, "src", "core", "deep.ts"), "deep\n");
  await writeFile(join(app.path, "src", "b.txt"), "b\n");
  await writeFile(join(app.path, "src", "a.txt"), "a\n");
  await writeFile(join(app.path, "docs", "x.txt"), "app docs\n");
  await writeFile(join(lib.path, "x.txt"), "lib x\n");
  await writeFile(join(lib.path, "only-lib.txt"), "only in lib\n");
  await symlink(join(base, "outside.txt"), join(app.path, "link-out.txt"));
  await symlink(base, join(app.path, "link-out-dir"));
  await symlink(join(app.path, "src", "main.ts"), join(app.path, "link-in.ts"));
});
afterAll(async () => {
  // [>]: The file exists only once its test ran; without it there is nothing to unlock.
  await chmod(join(app.path, "locked.txt"), 0o600).catch(() => {});
  await chmod(join(app.path, "w7"), 0o755).catch(() => {});
  await rm(base, { recursive: true, force: true });
});

describe("readWorkspaceEntry in one folder", () => {
  test("reads a file as UTF-8", async () => {
    await writeFile(join(app.path, "utf8.txt"), "héllo ✓\n");
    expect(await readWorkspaceEntry([app], "utf8.txt")).toEqual({ status: "ok", kind: "file", text: "héllo ✓\n" });
  });

  test("lists a folder's direct children, sorted by name, folders suffixed with /", async () => {
    expect(await readWorkspaceEntry([app], "src/")).toEqual({
      status: "ok",
      kind: "folder",
      entries: ["a.txt", "b.txt", "core/", "main.ts"],
    });
    expect(await readWorkspaceEntry([app], "src")).toMatchObject({ kind: "folder" });
  });

  test("lists a symlink to a folder with /, and a symlink to a file or a broken one as a plain name", async () => {
    const links = join(app.path, "links");
    await mkdir(links);
    await symlink(join(app.path, "src", "core"), join(links, "to-folder"));
    await symlink(join(app.path, "src", "main.ts"), join(links, "to-file"));
    await symlink(join(app.path, "nowhere"), join(links, "broken"));
    await symlink(join(links, "loop"), join(links, "loop"));
    expect(await readWorkspaceEntry([app], "links/")).toEqual({
      status: "ok",
      kind: "folder",
      entries: ["broken", "loop", "to-file", "to-folder/"],
    });
  });

  test("lists a symlink whose target cannot be checked as a plain name, the rest of the listing intact", async () => {
    const sealed = join(base, "sealed");
    await mkdir(join(sealed, "inner"), { recursive: true });
    const links = join(app.path, "sealed-links");
    await mkdir(links);
    await symlink(join(sealed, "inner"), join(links, "forbidden"));
    await writeFile(join(links, "plain.txt"), "plain\n");
    await chmod(sealed, 0o000);
    try {
      expect(await readWorkspaceEntry([app], "sealed-links/")).toEqual({
        status: "ok",
        kind: "folder",
        entries: ["forbidden", "plain.txt"],
      });
    } finally {
      await chmod(sealed, 0o700);
    }
  });

  test("refuses a path that leaves the folder, existing or not", async () => {
    for (const path of ["../outside.txt", "../nothing.txt", "src/../../outside.txt", join(base, "outside.txt")]) {
      expect(await readWorkspaceEntry([app], path)).toEqual({ status: "outsideWorkspace", kind: "file" });
    }
  });

  test("refuses a symlink that points outside the folder", async () => {
    expect(await readWorkspaceEntry([app], "link-out.txt")).toEqual({ status: "outsideWorkspace", kind: "file" });
    expect(await readWorkspaceEntry([app], "link-out-dir/outside.txt")).toEqual({
      status: "outsideWorkspace",
      kind: "file",
    });
  });

  test("follows a symlink that stays inside the folder, and accepts an absolute path inside it", async () => {
    expect(await readWorkspaceEntry([app], "link-in.ts")).toEqual({ status: "ok", kind: "file", text: "export {};\n" });
    expect(await readWorkspaceEntry([app], join(app.path, "src", "main.ts"))).toMatchObject({ status: "ok" });
  });

  test("reports a missing path, as a folder when it ends with /", async () => {
    expect(await readWorkspaceEntry([app], "gone.txt")).toEqual({ status: "missing", kind: "file" });
    expect(await readWorkspaceEntry([app], "gone/")).toEqual({ status: "missing", kind: "folder" });
    expect(await readWorkspaceEntry([app], "src/main.ts/x")).toEqual({ status: "missing", kind: "file" });
  });

  test("calls a file binary when its first 8 KiB hold a NUL byte, and reads it when the NUL comes later", async () => {
    await writeFile(join(app.path, "image.bin"), Buffer.from([0x89, 0x50, 0x00, 0x47]));
    expect(await readWorkspaceEntry([app], "image.bin")).toEqual({ status: "binary", kind: "file" });

    await writeFile(join(app.path, "late-nul.txt"), `${"a".repeat(8 * 1024)}\0`);
    expect(await readWorkspaceEntry([app], "late-nul.txt")).toMatchObject({ status: "ok", kind: "file" });
  });

  test("refuses a file over 1 MiB and reads one of exactly 1 MiB", async () => {
    await writeFile(join(app.path, "big.txt"), "a".repeat(1024 * 1024 + 1));
    expect(await readWorkspaceEntry([app], "big.txt")).toEqual({ status: "tooLarge", kind: "file" });

    await writeFile(join(app.path, "limit.txt"), "a".repeat(1024 * 1024));
    expect(await readWorkspaceEntry([app], "limit.txt")).toMatchObject({ status: "ok", kind: "file" });
  });

  test("reports a file it may not read as unreadable, with the error code", async () => {
    await writeFile(join(app.path, "locked.txt"), "x");
    await chmod(join(app.path, "locked.txt"), 0o000);
    expect(await readWorkspaceEntry([app], "locked.txt")).toEqual({
      status: "unreadable",
      kind: "file",
      cause: "EACCES",
    });
  });

  test("reports a path that is neither a file nor a folder as unreadable, without opening it", async () => {
    Bun.spawnSync(["/usr/bin/mkfifo", join(app.path, "pipe")]);
    expect(await readWorkspaceEntry([app], "pipe")).toEqual({
      status: "unreadable",
      kind: "file",
      cause: "not a file or folder",
    });
  });

  test("refuses everything when no folder is open", async () => {
    expect(await readWorkspaceEntry([], "src/main.ts")).toEqual({ status: "outsideWorkspace", kind: "file" });
  });

  /** A read that takes a PDF as its text, never stopped. */
  const asText = { signal: new AbortController().signal };

  test("names a PDF by its name's end in any case, a file named .pdf included", () => {
    for (const path of ["/w/a.pdf", "/w/A.PDF", "/w/b.PdF", "/w/.pdf", "/w/.PDF", "/w/x.tar.pdf"]) {
      expect([path, isPdfPath(path)]).toEqual([path, true]);
    }
    for (const path of ["/w/a.pdfx", "/w/pdf", "/w/a.pdf.txt", "/w/a_pdf", "/w/dir.pdf/a.txt"]) {
      expect([path, isPdfPath(path)]).toEqual([path, false]);
    }
  });

  test("reads a PDF, even all-ASCII, as its text only when asked, and as binary from every other reader", async () => {
    // [>]: All ASCII, so a reader that skipped the name check would give its source as text.
    const pdf = pdfBytes([["Body text"]]);
    for (const name of ["paper.pdf", ".pdf", "UPPER.PDF"]) {
      await writeFile(join(app.path, name), pdf);
      expect([name, await readWorkspaceEntry([app], name)]).toEqual([name, { status: "binary", kind: "file" }]);
      expect([name, await readWorkspaceEntryAt([app], join(app.path, name))]).toEqual([
        name,
        { status: "binary", kind: "file" },
      ]);
      expect([name, await readFileOutsideWorkspace(join(app.path, name))]).toEqual([
        name,
        { status: "binary", kind: "file" },
      ]);
      expect([name, await readWorkspaceEntry([app], name, {}, [], asText)]).toEqual([
        name,
        { status: "ok", kind: "file", text: "[page 1 of 1]\nBody text\n" },
      ]);
    }
    await symlink("paper.pdf", join(app.path, "AGENTS.md"));
    expect(await readWorkspaceEntryAt([app], join(app.path, "AGENTS.md"))).toEqual({ status: "binary", kind: "file" });
    expect(await readFileOutsideWorkspace(join(app.path, "AGENTS.md"))).toEqual({ status: "binary", kind: "file" });
  });

  test("carries a PDF text's cut note beside its text, never in it", async () => {
    // [>]: A reader answer of two long pages, over the 1 MiB cap in a few lines; the bytes only reach it.
    await writeFile(join(app.path, "long.pdf"), pdfBytes([["x"]]));
    const answer = join(base, "long-answer.json");
    const pages = ["x".repeat(600_000), "y".repeat(1024 * 1024 + 1 - 600_000)];
    await writeFile(answer, JSON.stringify({ status: "ok", pageCount: 3, pages, cut: true }));
    const reader = join(base, "long-reader");
    await writeFile(reader, `#!/bin/sh\ncat >/dev/null\ncat '${answer}'\n`);
    await chmod(reader, 0o755);
    const entry = await readWorkspaceEntry([app], "long.pdf", { pdf: { sandboxExec: reader } }, [], asText);
    expect(entry).toMatchObject({
      status: "ok",
      kind: "file",
      cutNote:
        "[PDF text cut: pages 2-3 of 3 not shown in full; a PDF read keeps at most 1 MiB of text and 2000 pages]",
    });
    const text = entry.status === "ok" && entry.kind === "file" ? entry.text : "";
    expect(text.startsWith("[page 1 of 3]\nxxx")).toBe(true);
    expect(text.split("\n").length).toBe(5);
    expect(text).not.toContain("PDF text cut");
  });

  test("decides PDF or text by the real path's name, through a symlink either way", async () => {
    await mkdir(join(app.path, "alias"));
    await writeFile(join(app.path, "alias", "real.pdf"), pdfBytes([["Linked text"]]));
    await writeFile(join(app.path, "alias", "real.txt"), "%PDF-1.4 but text\n");
    await symlink("real.pdf", join(app.path, "alias", "to-pdf.txt"));
    await symlink("real.txt", join(app.path, "alias", "to-text.pdf"));
    expect(await readWorkspaceEntry([app], "alias/to-pdf.txt", {}, [], asText)).toEqual({
      status: "ok",
      kind: "file",
      text: "[page 1 of 1]\nLinked text\n",
    });
    expect(await readWorkspaceEntry([app], "alias/to-text.pdf", {}, [], asText)).toEqual({
      status: "ok",
      kind: "file",
      text: "%PDF-1.4 but text\n",
    });
  });

  test("refuses to write a PDF, all-ASCII or new, and still writes a text file that starts with %PDF", async () => {
    await writeFile(join(app.path, "ascii.PDF"), pdfBytes([["Plain"]]));
    await writeFile(join(app.path, "starts.txt"), "%PDF-1.4\n");
    await mkdir(join(app.path, "dot"));
    await writeFile(join(app.path, "dot", ".pdf"), pdfBytes([["Plain"]]));
    expect(await locateWriteTarget([app], "ascii.PDF")).toEqual({ status: "pdf" });
    expect(await locateWriteTarget([app], "dot/.pdf")).toEqual({ status: "pdf" });
    expect(await locateWriteTarget([app], "dot/.Pdf")).toEqual({ status: "pdf" });
    expect(await locateWriteTarget([app], "new/report.pdf")).toEqual({ status: "pdf" });
    expect(await locateWriteTarget([app], "starts.txt")).toMatchObject({ status: "ok", before: "%PDF-1.4\n" });
  });

  test("gives a symlink, folder, or outside reason before the PDF refusal", async () => {
    await writeFile(join(app.path, "real.pdf"), pdfBytes([["Plain"]]));
    await symlink("real.pdf", join(app.path, "link.pdf"));
    await symlink(join(base, "outside.txt"), join(app.path, "away.pdf"));
    await mkdir(join(app.path, "slides.pdf"));
    expect(await locateWriteTarget([app], "link.pdf")).toEqual({ status: "symlink" });
    expect(await locateWriteTarget([app], "away.pdf")).toEqual({ status: "outsideWorkspace" });
    expect(await locateWriteTarget([app], "slides.pdf")).toEqual({ status: "folder" });
    expect(await locateWriteTarget([app], "../elsewhere.pdf")).toEqual({ status: "outsideWorkspace" });
  });

  test("loads a PDF's bytes only while its read's deadline holds, asked before each chunk", async () => {
    await writeFile(join(app.path, "late.pdf"), pdfBytes([["Late"]]));
    const seam = { pdf: { sandboxExec: "/nonexistent/sandbox-exec", timeoutMs: 0 } };
    expect(await readWorkspaceEntry([app], "late.pdf", seam, [], asText)).toEqual({
      status: "unreadable",
      kind: "file",
      cause: "reading the PDF took over 0 seconds",
    });
  });

  test("refuses a PDF over 32 MiB whole, before any reader runs", async () => {
    await writeFile(join(app.path, "huge.pdf"), Buffer.alloc(32 * 1024 * 1024 + 1));
    expect(await readWorkspaceEntry([app], "huge.pdf", {}, [], asText)).toEqual({
      status: "unreadable",
      kind: "file",
      cause: "the PDF is larger than 32 MiB",
    });
  });
});

describe("readWorkspaceEntry with read-only roots", () => {
  // [>]: Two loaded skills' folders outside the workspace, given by their real paths as discovery gives them.
  let one: string;
  let two: string;
  beforeAll(async () => {
    await mkdir(join(base, "skills", "one"), { recursive: true });
    await mkdir(join(base, "skills", "two"));
    await writeFile(join(base, "skills", "one", "a.md"), "one\n");
    await writeFile(join(base, "skills", "two", "b.md"), "two\n");
    await symlink(join(base, "skills", "two", "b.md"), join(base, "skills", "one", "to-two.md"));
    await symlink(join(app.path, "src", "main.ts"), join(base, "skills", "one", "to-workspace.ts"));
    one = await realpath(join(base, "skills", "one"));
    two = await realpath(join(base, "skills", "two"));
  });

  test("reads a file of a read-only root by its absolute path, never by a relative one", async () => {
    expect(await readWorkspaceEntry([app], join(one, "a.md"), {}, [one, two])).toEqual({
      status: "ok",
      kind: "file",
      text: "one\n",
    });
    expect(await readWorkspaceEntry([], "a.md", {}, [one])).toEqual({ status: "outsideWorkspace", kind: "file" });
  });

  test("reads a file of a read-only root with no workspace folder open", async () => {
    expect(await readWorkspaceEntry([], join(one, "a.md"), {}, [one])).toEqual({
      status: "ok",
      kind: "file",
      text: "one\n",
    });
  });

  test("reads the literal path inside a read-only root, never one a folder name reroutes it to", async () => {
    // [>]: A multi-root folder named after the root's first component (`/private` on macOS) would reroute the path.
    const name = `/${one.split("/")[1]}`;
    const decoyRoot: WorkspaceRoot = { name, path: join(base, "decoy") };
    const decoy = join(decoyRoot.path, one.slice(name.length + 1), "a.md");
    await mkdir(dirname(decoy), { recursive: true });
    await writeFile(decoy, "decoy\n");
    expect(await readWorkspaceEntry([decoyRoot, lib], join(one, "a.md"), {}, [one])).toEqual({
      status: "ok",
      kind: "file",
      text: "one\n",
    });
  });

  test("an absolute path in no read-only root still goes through a folder name that prefixes it", async () => {
    const named: WorkspaceRoot = { name: "/private", path: join(base, "named") };
    await mkdir(named.path, { recursive: true });
    await writeFile(join(named.path, "named.txt"), "named\n");
    expect(await readWorkspaceEntry([named, lib], "/private/named.txt", {}, [one])).toEqual({
      status: "ok",
      kind: "file",
      text: "named\n",
    });
  });

  test("holds a path to the deepest read-only root that holds it, the outer root listed first", async () => {
    const outer = join(one, "outer");
    const inner = join(outer, "inner");
    await mkdir(inner, { recursive: true });
    await writeFile(join(outer, "other.md"), "outer\n");
    await symlink(join(outer, "other.md"), join(inner, "escape.md"));
    expect(await readWorkspaceEntry([], join(inner, "escape.md"), {}, [outer, inner])).toEqual({
      status: "outsideWorkspace",
      kind: "file",
    });
    expect(await readWorkspaceEntry([], join(outer, "other.md"), {}, [outer, inner])).toMatchObject({ status: "ok" });
  });

  test("refuses a symlink out of its own root, into another read-only root or into the workspace", async () => {
    for (const name of ["to-two.md", "to-workspace.ts"]) {
      expect(await readWorkspaceEntry([app], join(one, name), {}, [one, two])).toEqual({
        status: "outsideWorkspace",
        kind: "file",
      });
    }
  });

  test("a read-only root inside a workspace opened through a symlink follows the workspace rules", async () => {
    // [>]: `app.path` sits under /var, its real path under /private/var; discovery gives the skill's real folder.
    const folder = join(app.path, ".agents", "skills", "inside");
    await mkdir(folder, { recursive: true });
    await symlink(join(app.path, "src", "main.ts"), join(folder, "reference.ts"));
    await symlink(join(base, "outside.txt"), join(folder, "out.txt"));
    const skill = await realpath(folder);
    expect(await readWorkspaceEntry([app], join(skill, "reference.ts"), {}, [skill])).toEqual({
      status: "ok",
      kind: "file",
      text: "export {};\n",
    });
    expect(await readWorkspaceEntry([app], join(skill, "out.txt"), {}, [skill])).toEqual({
      status: "outsideWorkspace",
      kind: "file",
    });
  });

  test("a written path under a link to the root is outside: the root is matched as given", async () => {
    // [>]: A link made here, so the test needs no system symlink such as macOS's /var (absent on Linux).
    await symlink(join(base, "skills"), join(base, "skills-link"));
    expect(await readWorkspaceEntry([], join(base, "skills-link", "one", "a.md"), {}, [one])).toEqual({
      status: "outsideWorkspace",
      kind: "file",
    });
  });

  test("refuses a file swapped for a symlink out after the check", async () => {
    await writeFile(join(one, "swapped.md"), "inside\n");
    const swap = async () => {
      await unlink(join(one, "swapped.md"));
      await symlink(join(base, "outside.txt"), join(one, "swapped.md"));
    };
    expect(await readWorkspaceEntry([], join(one, "swapped.md"), { beforeOpen: swap }, [one])).toEqual({
      status: "outsideWorkspace",
      kind: "file",
    });
  });
});

describe("readWorkspaceEntry while the path changes", () => {
  // [>]: The swap runs where a concurrent rename would land: after the boundary check, before the open.
  test("refuses a file swapped for a symlink to an outside file after the check", async () => {
    await writeFile(join(app.path, "swapped.txt"), "inside\n");
    const swap = async () => {
      await unlink(join(app.path, "swapped.txt"));
      await symlink(join(base, "outside.txt"), join(app.path, "swapped.txt"));
    };
    expect(await readWorkspaceEntry([app], "swapped.txt", { beforeOpen: swap })).toEqual({
      status: "outsideWorkspace",
      kind: "file",
    });
  });

  test("refuses a file whose parent folder is swapped for a symlink to an outside folder after the check", async () => {
    const outsideDir = join(base, "outside-dir");
    await mkdir(outsideDir);
    await writeFile(join(outsideDir, "x.txt"), "secret\n");
    await mkdir(join(app.path, "moved"));
    await writeFile(join(app.path, "moved", "x.txt"), "inside\n");
    const swap = async () => {
      await rename(join(app.path, "moved"), join(base, "moved-away"));
      await symlink(outsideDir, join(app.path, "moved"));
    };
    expect(await readWorkspaceEntry([app], "moved/x.txt", { beforeOpen: swap })).toEqual({
      status: "outsideWorkspace",
      kind: "file",
    });
  });

  test("judges a file swapped for a symlink inside by the name of the file it opened", async () => {
    const pdf = pdfBytes([["Swapped in"]]);
    await writeFile(join(app.path, "swap-target.pdf"), pdf);
    await writeFile(join(app.path, "swap-target.txt"), "plain\n");
    const swapTo = (name: string, target: string) => async () => {
      await unlink(join(app.path, name));
      await symlink(target, join(app.path, name));
    };
    const asText = { signal: new AbortController().signal };
    for (const pdfRead of [undefined, asText]) {
      // [>]: The last round left a link there: writing through it would replace the PDF.
      await rm(join(app.path, "swap-notes.txt"), { force: true });
      await writeFile(join(app.path, "swap-notes.txt"), "plain\n");
      const read = await readWorkspaceEntry(
        [app],
        "swap-notes.txt",
        { beforeOpen: swapTo("swap-notes.txt", "swap-target.pdf") },
        [],
        pdfRead,
      );
      expect(read).toEqual(
        pdfRead
          ? { status: "ok", kind: "file", text: "[page 1 of 1]\nSwapped in\n" }
          : { status: "binary", kind: "file" },
      );
    }
    await writeFile(join(app.path, "swap-paper.pdf"), pdf);
    const beforeOpen = swapTo("swap-paper.pdf", "swap-target.txt");
    expect(await readWorkspaceEntry([app], "swap-paper.pdf", { beforeOpen }, [], asText)).toEqual({
      status: "ok",
      kind: "file",
      text: "plain\n",
    });
  });

  test("refuses a folder swapped for a symlink to an outside folder after the check", async () => {
    await mkdir(join(app.path, "listed"));
    const swap = async () => {
      await rename(join(app.path, "listed"), join(base, "listed-away"));
      await symlink(base, join(app.path, "listed"));
    };
    expect(await readWorkspaceEntry([app], "listed/", { beforeOpen: swap })).toEqual({
      status: "outsideWorkspace",
      kind: "folder",
    });
  });
});

describe("readFileOutsideWorkspace while the path changes", () => {
  test("judges a file swapped for a symlink before the open by the name of the file it opened", async () => {
    const folder = join(base, "outside-swap");
    await mkdir(folder);
    await writeFile(join(folder, "paper.pdf"), pdfBytes([["Body text"]]));
    await writeFile(join(folder, "AGENTS.md"), "# Notes\n");
    const swap = async () => {
      await unlink(join(folder, "AGENTS.md"));
      await symlink("paper.pdf", join(folder, "AGENTS.md"));
    };
    expect(await readFileOutsideWorkspace(join(folder, "AGENTS.md"), { beforeOpen: swap })).toEqual({
      status: "binary",
      kind: "file",
    });
  });

  test("refuses a file its path no longer names once open", async () => {
    // [>]: The link moves to another file between the resolve and the open, so the handle holds the old target.
    const folder = join(base, "outside-relink");
    await mkdir(folder);
    await writeFile(join(folder, "first.md"), "first\n");
    await writeFile(join(folder, "second.md"), "second\n");
    await symlink("first.md", join(folder, "AGENTS.md"));
    const relink = async () => {
      await unlink(join(folder, "AGENTS.md"));
      await symlink("second.md", join(folder, "AGENTS.md"));
    };
    expect(await readFileOutsideWorkspace(join(folder, "AGENTS.md"), { beforeOpen: relink })).toEqual({
      status: "unreadable",
      kind: "file",
      cause: "the file changed while read",
    });
    expect(await readFileOutsideWorkspace(join(folder, "AGENTS.md"))).toEqual({
      status: "ok",
      kind: "file",
      text: "second\n",
    });
  });
  test("refuses a file removed once open as changed, never as missing", async () => {
    const folder = join(base, "outside-removed");
    await mkdir(folder);
    await writeFile(join(folder, "AGENTS.md"), "# Notes\n");
    const remove = () => unlink(join(folder, "AGENTS.md"));
    expect(await readFileOutsideWorkspace(join(folder, "AGENTS.md"), { afterOpen: remove })).toEqual({
      status: "unreadable",
      kind: "file",
      cause: "the file changed while read",
    });
    expect(await readFileOutsideWorkspace(join(folder, "AGENTS.md"))).toEqual({ status: "missing", kind: "file" });
  });
});

describe("unwritableText", () => {
  test("accepts text that reads back as written: a NUL past the first 8 KiB, a byte order mark, a whole emoji", () => {
    expect(unwritableText("")).toBeUndefined();
    expect(unwritableText(`${"a".repeat(8 * 1024)}\u0000`)).toBeUndefined();
    expect(unwritableText("\uFEFFsmile 😀\n")).toBeUndefined();
    expect(unwritableText("a".repeat(1024 * 1024))).toBeUndefined();
  });

  test("refuses a NUL in the first 8 KiB, an unpaired surrogate, and over 1 MiB once encoded", () => {
    expect(unwritableText(`${"a".repeat(8 * 1024 - 1)}\u0000`)).toBe("binary");
    expect(unwritableText("a\uD800")).toBe("notUtf8");
    expect(unwritableText("\uDE00a")).toBe("notUtf8");
    expect(unwritableText("é".repeat(512 * 1024 + 1))).toBe("tooLarge");
  });
});

describe("writeWorkspaceFile with text that would not read back", () => {
  test("refuses it before touching the disk: no folder, no temporary file, the file kept", async () => {
    await mkdir(join(app.path, "unwritable"));
    await writeFile(join(app.path, "unwritable", "a.txt"), "kept\n");
    const target = await locateWriteTarget([app], "unwritable/a.txt");
    if (target.status !== "ok") throw new Error(`not planned: ${target.status}`);
    expect(await writeWorkspaceFile([app], target.path, target.before, "a\u0000b\n")).toEqual({
      status: "unwritable",
      reason: "binary",
    });
    expect(await writeWorkspaceFile([app], join(app.path, "unwritable", "new", "b.txt"), undefined, "\uD800")).toEqual({
      status: "unwritable",
      reason: "notUtf8",
    });
    expect(await readdir(join(app.path, "unwritable"))).toEqual(["a.txt"]);
    expect(await readFile(join(app.path, "unwritable", "a.txt"), "utf8")).toBe("kept\n");
  });
});

describe("writeWorkspaceFile while the file changes", () => {
  // [>]: Each hook runs where a concurrent writer could land; the planned `before` comes from a real plan.
  async function planned(path: string): Promise<{ target: string; before: string | undefined }> {
    const target = await locateWriteTarget([app], path);
    if (target.status !== "ok") throw new Error(`not planned: ${target.status}`);
    return { target: target.path, before: target.before };
  }

  async function temporaryFiles(folder: string): Promise<string[]> {
    return (await readdir(folder)).filter((name) => name.includes(".broke-code-"));
  }

  test("refuses a file edited after the new text is staged, keeping the edit and leaving no temporary file", async () => {
    await mkdir(join(app.path, "w1"));
    await writeFile(join(app.path, "w1", "a.txt"), "original\n");
    const { target, before } = await planned("w1/a.txt");
    const edit = () => writeFile(join(app.path, "w1", "a.txt"), "user edit\n");
    expect(await writeWorkspaceFile([app], target, before, "agent edit\n", { afterTempWritten: edit })).toEqual({
      status: "changed",
    });
    expect(await readFile(join(app.path, "w1", "a.txt"), "utf8")).toBe("user edit\n");
    expect(await temporaryFiles(join(app.path, "w1"))).toEqual([]);
  });

  test("takes a file that came to hold the new text meanwhile as already written, leaving no temporary file", async () => {
    await mkdir(join(app.path, "w2"));
    await writeFile(join(app.path, "w2", "a.txt"), "original\n");
    const { target, before } = await planned("w2/a.txt");
    const same = () => writeFile(join(app.path, "w2", "a.txt"), "agent edit\n");
    expect(await writeWorkspaceFile([app], target, before, "agent edit\n", { afterTempWritten: same })).toEqual({
      status: "alreadyWritten",
    });
    expect(await temporaryFiles(join(app.path, "w2"))).toEqual([]);
  });

  test("never clobbers a new file created after the last check", async () => {
    await mkdir(join(app.path, "w3"));
    const { target, before } = await planned("w3/new.txt");
    const create = () => writeFile(join(app.path, "w3", "new.txt"), "theirs\n");
    expect(await writeWorkspaceFile([app], target, before, "mine\n", { afterLastCheck: create })).toEqual({
      status: "changed",
    });
    expect(await readFile(join(app.path, "w3", "new.txt"), "utf8")).toBe("theirs\n");
    expect(await temporaryFiles(join(app.path, "w3"))).toEqual([]);
  });

  test("goes on when a missing folder is created meanwhile, and refuses one created as a symlink out", async () => {
    await mkdir(join(app.path, "w4"));
    const made = await planned("w4/made/a.txt");
    const create = () => mkdir(join(app.path, "w4", "made")).then(() => {});
    expect(await writeWorkspaceFile([app], made.target, made.before, "a\n", { afterCheck: create })).toEqual({
      status: "written",
      realPath: await realIn("w4", "made", "a.txt"),
    });
    expect(await readFile(join(app.path, "w4", "made", "a.txt"), "utf8")).toBe("a\n");

    const outsideDir = join(base, "outside-w4");
    await mkdir(outsideDir);
    const linked = await planned("w4/linked/a.txt");
    const link = () => symlink(outsideDir, join(app.path, "w4", "linked"));
    // [>]: Not even the temporary file may land outside, however briefly.
    const seenOutside: string[][] = [];
    const look = async () => {
      seenOutside.push(await readdir(outsideDir));
    };
    const seam = { afterCheck: link, afterTempWritten: look };
    expect(await writeWorkspaceFile([app], linked.target, linked.before, "a\n", seam)).toEqual({
      status: "outsideWorkspace",
    });
    expect(seenOutside).toEqual([]);
    expect(await readdir(outsideDir)).toEqual([]);
  });

  test("refuses when the folder is swapped for a link to another folder inside once the new text is staged", async () => {
    await mkdir(join(app.path, "w5", "sub"), { recursive: true });
    await mkdir(join(app.path, "w5", "other"));
    const { target, before } = await planned("w5/sub/a.txt");
    const swap = async () => {
      await rename(join(app.path, "w5", "sub"), join(app.path, "w5", "sub-moved"));
      await symlink(join(app.path, "w5", "other"), join(app.path, "w5", "sub"));
    };
    expect(await writeWorkspaceFile([app], target, before, "a\n", { afterTempWritten: swap })).toEqual({
      status: "changed",
    });
    expect(await readdir(join(app.path, "w5", "other"))).toEqual([]);
  });

  test("keeps the staged text private until it takes an existing file's place, then gives it the file's bits", async () => {
    await mkdir(join(app.path, "w6"));
    for (const mode of [0o600, 0o644]) {
      const file = join(app.path, "w6", `mode-${mode.toString(8)}.txt`);
      await writeFile(file, "old\n");
      await chmod(file, mode);
      const { target, before } = await planned(`w6/mode-${mode.toString(8)}.txt`);
      const stagedModes: number[] = [];
      const look = async () => {
        for (const name of await temporaryFiles(join(app.path, "w6"))) {
          stagedModes.push((await stat(join(app.path, "w6", name))).mode & 0o777);
        }
      };
      expect(await writeWorkspaceFile([app], target, before, "new\n", { afterTempWritten: look })).toEqual({
        status: "written",
        realPath: await realIn("w6", `mode-${mode.toString(8)}.txt`),
      });
      expect(stagedModes).toEqual([0o600]);
      expect((await stat(file)).mode & 0o777).toBe(mode);
    }
  });

  test("writes a file whose name is 250 bytes long, its temporary name cut whole characters under 255 bytes", async () => {
    await mkdir(join(app.path, "w8"));
    // [>]: 2 + 82 * 3 + 2 = 250 bytes: a cut at a fixed byte count would land inside a character.
    const name = `ab${"€".repeat(82)}é`;
    expect(Buffer.byteLength(name)).toBe(250);
    const { target, before } = await planned(`w8/${name}`);
    const staged: string[] = [];
    const look = async () => {
      staged.push(...(await temporaryFiles(join(app.path, "w8"))));
    };
    expect(await writeWorkspaceFile([app], target, before, "long\n", { afterTempWritten: look })).toEqual({
      status: "written",
      realPath: await realIn("w8", name),
    });
    expect(await readFile(join(app.path, "w8", name), "utf8")).toBe("long\n");
    expect(staged).toHaveLength(1);
    expect(Buffer.byteLength(staged[0]!)).toBeLessThanOrEqual(255);
    expect(staged[0]).toMatch(/^\.ab€+\.broke-code-[0-9a-f]{12}\.tmp$/);
    expect(await readdir(join(app.path, "w8"))).toEqual([name]);
  });

  test("names a temporary file it could not remove, with the cause, leaving the file as it was", async () => {
    await mkdir(join(app.path, "w7"));
    await writeFile(join(app.path, "w7", "a.txt"), "original\n");
    const { target, before } = await planned("w7/a.txt");
    const lock = () => chmod(join(app.path, "w7"), 0o555);
    const outcome = await writeWorkspaceFile([app], target, before, "new\n", { afterLastCheck: lock });
    expect(outcome).toEqual({
      status: "notWritten",
      cause: "EACCES",
      leftover: { name: expect.stringMatching(/^\.a\.txt\.broke-code-[0-9a-f]{12}\.tmp$/), cause: "EACCES" },
    });
    expect(await readFile(join(app.path, "w7", "a.txt"), "utf8")).toBe("original\n");
    expect(await temporaryFiles(join(app.path, "w7"))).toEqual([outcome.leftover!.name]);
  });

  test("reports a target deleted between its check and its read as missing", async () => {
    await writeFile(join(app.path, "vanishing.txt"), "here\n");
    const remove = () => unlink(join(app.path, "vanishing.txt"));
    expect(await locateWriteTarget([app], "vanishing.txt", { beforeOpen: remove })).toEqual({ status: "missing" });
    expect(existsSync(join(app.path, "vanishing.txt"))).toBe(false);
  });
});

describe("removeWorkspaceFile", () => {
  test("removes a file that holds the expected text, and calls a missing file already removed", async () => {
    await mkdir(join(app.path, "r1"));
    await writeFile(join(app.path, "r1", "a.txt"), "made\n");
    expect(await removeWorkspaceFile([app], join(app.path, "r1", "a.txt"), "made\n")).toEqual({ status: "removed" });
    expect(await readdir(join(app.path, "r1"))).toEqual([]);
    expect(await removeWorkspaceFile([app], join(app.path, "r1", "a.txt"), "made\n")).toEqual({
      status: "alreadyRemoved",
    });
    expect(await removeWorkspaceFile([app], join(app.path, "r1", "gone", "a.txt"), "made\n")).toEqual({
      status: "alreadyRemoved",
    });
  });

  test("refuses a file holding other text, a BOM included, and leaves it byte-identical", async () => {
    await mkdir(join(app.path, "r2"));
    const file = join(app.path, "r2", "a.txt");
    await writeFile(file, "\uFEFFmade\n");
    expect(await removeWorkspaceFile([app], file, "made\n")).toEqual({ status: "changed" });
    expect(await readFile(file)).toEqual(Buffer.from("\uFEFFmade\n"));
  });

  test("refuses a symlink inside or out, a folder, and a path outside, leaving each as it is", async () => {
    await mkdir(join(app.path, "r3", "sub"), { recursive: true });
    await writeFile(join(app.path, "r3", "real.txt"), "made\n");
    await symlink(join(app.path, "r3", "real.txt"), join(app.path, "r3", "link.txt"));
    expect(await removeWorkspaceFile([app], join(app.path, "r3", "link.txt"), "made\n")).toEqual({
      status: "symlink",
    });
    expect(await removeWorkspaceFile([app], join(app.path, "link-out.txt"), "secret\n")).toEqual({
      status: "outsideWorkspace",
    });
    expect(await removeWorkspaceFile([app], join(app.path, "r3", "sub"), "made\n")).toEqual({ status: "folder" });
    expect(await removeWorkspaceFile([app], join(base, "outside.txt"), "secret\n")).toEqual({
      status: "outsideWorkspace",
    });
    expect((await readdir(join(app.path, "r3"))).sort()).toEqual(["link.txt", "real.txt", "sub"]);
    expect(await readFile(join(app.path, "r3", "real.txt"), "utf8")).toBe("made\n");
    expect(await readFile(join(base, "outside.txt"), "utf8")).toBe("secret\n");
    expect(existsSync(join(app.path, "link-out.txt"))).toBe(true);
  });

  test("refuses a file whose folder is swapped for a link out after the check, removing nothing", async () => {
    await mkdir(join(app.path, "r4", "sub"), { recursive: true });
    await writeFile(join(app.path, "r4", "sub", "a.txt"), "made\n");
    const outsideDir = join(base, "outside-r4");
    await mkdir(outsideDir);
    await writeFile(join(outsideDir, "a.txt"), "made\n");
    const swap = async () => {
      await rename(join(app.path, "r4", "sub"), join(app.path, "r4", "sub-moved"));
      await symlink(outsideDir, join(app.path, "r4", "sub"));
    };
    const outcome = await removeWorkspaceFile([app], join(app.path, "r4", "sub", "a.txt"), "made\n", {
      afterCheck: swap,
    });
    expect(outcome).toEqual({ status: "outsideWorkspace" });
    expect(await readFile(join(outsideDir, "a.txt"), "utf8")).toBe("made\n");
  });

  test("names the cause when the file cannot be removed, leaving it", async () => {
    await mkdir(join(app.path, "r5"));
    await writeFile(join(app.path, "r5", "a.txt"), "made\n");
    await chmod(join(app.path, "r5"), 0o555);
    try {
      expect(await removeWorkspaceFile([app], join(app.path, "r5", "a.txt"), "made\n")).toEqual({
        status: "notRemoved",
        cause: "EACCES",
      });
    } finally {
      await chmod(join(app.path, "r5"), 0o755);
    }
    expect(await readFile(join(app.path, "r5", "a.txt"), "utf8")).toBe("made\n");
  });
});

describe("readWorkspaceEntry in several folders", () => {
  test("reads from the folder named by the first segment", async () => {
    expect(await readWorkspaceEntry([app, lib], "lib/x.txt")).toEqual({ status: "ok", kind: "file", text: "lib x\n" });
    expect(await readWorkspaceEntry([app, lib], "app/docs/x.txt")).toMatchObject({ text: "app docs\n" });
    expect(await readWorkspaceEntry([app, lib], "lib")).toEqual({
      status: "ok",
      kind: "folder",
      entries: ["only-lib.txt", "x.txt"],
    });
  });

  test("reads from a folder whose custom name holds a /, preferring the longest name that prefixes the path", async () => {
    const libsCore = { name: "libs/core", path: lib.path };
    const libs = { name: "libs", path: app.path };
    expect(await readWorkspaceEntry([libs, libsCore], "libs/core/x.txt")).toEqual({
      status: "ok",
      kind: "file",
      text: "lib x\n",
    });
    expect(await readWorkspaceEntry([libs, libsCore], "libs/docs/x.txt")).toMatchObject({ text: "app docs\n" });
    expect(await readWorkspaceEntry([libs, libsCore], "libs/core")).toMatchObject({ status: "ok", kind: "folder" });
  });

  test("otherwise reads from the first folder that holds the path", async () => {
    expect(await readWorkspaceEntry([app, lib], "docs/x.txt")).toMatchObject({ text: "app docs\n" });
    expect(await readWorkspaceEntry([app, lib], "only-lib.txt")).toMatchObject({ text: "only in lib\n" });
    expect(await readWorkspaceEntry([app, lib], "nowhere.txt")).toEqual({ status: "missing", kind: "file" });
  });

  test("still refuses a path that leaves every folder", async () => {
    expect(await readWorkspaceEntry([app, lib], "lib/../outside.txt")).toEqual({
      status: "outsideWorkspace",
      kind: "file",
    });
  });

  test("takes the first segment as a plain folder when only one folder is open", async () => {
    expect(await readWorkspaceEntry([lib], "lib/x.txt")).toEqual({ status: "missing", kind: "file" });
  });
});

describe("compareNames", () => {
  test("orders by UTF-16 code unit, equal names as equal", () => {
    expect(compareNames("B", "a")).toBe(-1);
    expect(compareNames("a", "B")).toBe(1);
    expect(compareNames("a-b", "a-b")).toBe(0);
  });
});

describe("truncateLines", () => {
  test("keeps a text within the limit whole and counts its lines, a final newline ending the last line", () => {
    expect(truncateLines("a\nb\n", 2)).toEqual({ text: "a\nb\n", lines: 2, omitted: 0 });
    expect(truncateLines("a\nb", 2)).toEqual({ text: "a\nb", lines: 2, omitted: 0 });
    expect(truncateLines("", 2)).toEqual({ text: "", lines: 0, omitted: 0 });
  });

  test("cuts a 2,001-line text to its first 2,000 lines", () => {
    const text = Array.from({ length: 2001 }, (_, index) => `line ${index + 1}`).join("\n");
    const cut = truncateLines(text, 2000);
    expect(cut.lines).toBe(2000);
    expect(cut.omitted).toBe(1);
    expect(cut.text.split("\n")).toHaveLength(2000);
    expect(cut.text.endsWith("line 2000")).toBe(true);
  });

  test("counts CR, LF, and CRLF as line breaks, and keeps each kept break as written", () => {
    expect(truncateLines("a\rb\r\nc\nd\r", 9)).toEqual({ text: "a\rb\r\nc\nd\r", lines: 4, omitted: 0 });
    expect(truncateLines("a\rb\r\nc\nd\r", 2)).toEqual({ text: "a\rb", lines: 2, omitted: 2 });
    expect(truncateLines("a\r\nb\r\nc\r\n", 2)).toEqual({ text: "a\r\nb", lines: 2, omitted: 1 });
  });
});
