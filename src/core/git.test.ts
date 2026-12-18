import { afterAll, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  diffWithoutPdfs,
  type ExtensionHandle,
  type GitApi,
  type GitLookup,
  type GitRepository,
  type GitUri,
  gitDiffReader,
  lookUpGit,
  MAX_DIFF_BYTES,
  MAX_NAMES_BYTES,
  noteLeftOutPdfs,
} from "./git";

type Listener = (state: "uninitialized" | "initialized") => void;

/**
 * An API in `state` running `gitPath`, with `repositories`; `fire` changes its state, `listening` counts its live
 * listeners.
 */
function fakeApi(state: GitApi["state"], getRepository: GitApi["getRepository"] = () => null, gitPath = "git") {
  const listeners = new Set<Listener>();
  const api: GitApi & { state: GitApi["state"] } = {
    git: { path: gitPath },
    state,
    repositories: [],
    getRepository,
    onDidChangeState: (listener) => {
      listeners.add(listener);
      return { dispose: () => listeners.delete(listener) };
    },
  };
  const fire = (next: GitApi["state"]) => {
    api.state = next;
    for (const listener of [...listeners]) listener(next);
  };
  return { api, fire, listening: () => listeners.size };
}

/** An active extension exporting `exports`; activating it again would give nothing usable. */
const active = (exports: unknown): ExtensionHandle => ({
  isActive: true,
  exports,
  activate: async () => undefined,
});

const gitExports = (api: GitApi, enabled = true) => ({ enabled, getAPI: () => api });

/** A signal that never aborts. */
const live = new AbortController().signal;

describe("lookUpGit", () => {
  test("reports gitUnavailable without the Git extension", async () => {
    expect(await lookUpGit(undefined)).toEqual({ kind: "gitUnavailable" });
  });

  test("reports gitUnavailable for exports of another shape", async () => {
    for (const exports of [undefined, null, "git", { enabled: "yes", getAPI: () => ({}) }, { enabled: true }]) {
      expect(await lookUpGit(active(exports))).toEqual({ kind: "gitUnavailable" });
    }
  });

  test("activates an inactive extension, and reports gitUnavailable when activation fails", async () => {
    const { api } = fakeApi("initialized");
    const inactive: ExtensionHandle = { isActive: false, exports: undefined, activate: async () => gitExports(api) };
    expect(await lookUpGit(inactive)).toEqual({ kind: "found", api });
    const failing: ExtensionHandle = {
      isActive: false,
      exports: undefined,
      activate: async () => {
        throw new Error("activation failed");
      },
    };
    const error = console.error;
    console.error = () => {};
    try {
      expect(await lookUpGit(failing)).toEqual({ kind: "gitUnavailable" });
    } finally {
      console.error = error;
    }
  });

  test("reports gitUnavailable when getAPI returns an API of another shape", async () => {
    const { api } = fakeApi("initialized");
    const shapes = [undefined, null, "api", { ...api, state: 1 }, { ...api, onDidChangeState: undefined }];
    const more = [
      { ...api, repositories: {} },
      { ...api, getRepository: "repo" },
      { ...api, git: {} },
    ];
    for (const shape of [...shapes, ...more]) {
      expect(await lookUpGit(active({ enabled: true, getAPI: () => shape }))).toEqual({ kind: "gitUnavailable" });
    }
  });

  test("reports gitDisabled when git is disabled, or when getAPI throws", async () => {
    const { api } = fakeApi("initialized");
    expect(await lookUpGit(active(gitExports(api, false)))).toEqual({ kind: "gitDisabled" });
    const throwing = {
      enabled: true,
      getAPI: () => {
        throw new Error("Git model not found");
      },
    };
    expect(await lookUpGit(active(throwing))).toEqual({ kind: "gitDisabled" });
  });

  test("finds an initialized API at once", async () => {
    const { api, listening } = fakeApi("initialized");
    expect(await lookUpGit(active(gitExports(api)))).toEqual({ kind: "found", api });
    expect(listening()).toBe(0);
  });

  test("waits for an uninitialized API to initialize, then stops listening", async () => {
    const { api, fire, listening } = fakeApi("uninitialized");
    let settled: GitLookup | undefined;
    const lookup = lookUpGit(active(gitExports(api)), 60_000).then((result) => {
      settled = result;
      return result;
    });
    await Bun.sleep(5);
    expect(settled).toBeUndefined();
    fire("uninitialized");
    await Bun.sleep(5);
    expect(settled).toBeUndefined();
    fire("initialized");
    expect(await lookup).toEqual({ kind: "found", api });
    expect(listening()).toBe(0);
  });

  test("goes on with the API once the wait times out, never initialized", async () => {
    const { api, listening } = fakeApi("uninitialized");
    const started = performance.now();
    expect(await lookUpGit(active(gitExports(api)), 20)).toEqual({ kind: "found", api });
    expect(performance.now() - started).toBeGreaterThanOrEqual(15);
    expect(listening()).toBe(0);
  });
});

describe("gitDiffReader", () => {
  const scratch = mkdtempSync(join(tmpdir(), "broke-code-git-"));
  afterAll(() => rmSync(scratch, { recursive: true, force: true }));
  const uri = (path: string): GitUri => ({ fsPath: path, toString: () => `file://${path}` });
  const repository = (root: string): GitRepository => ({ rootUri: uri(root), inputBox: { value: "" } });
  const found =
    (getRepository: GitApi["getRepository"], gitPath = "git") =>
    async (): Promise<GitLookup> => ({ kind: "found", api: fakeApi("initialized", getRepository, gitPath).api });

  /** A new repository at `scratch/<name>` holding `files`, committed; `git` runs git in it. */
  function gitRepository(name: string, files: Record<string, string>) {
    const root = join(scratch, name);
    mkdirSync(root);
    const git = (...args: string[]) => {
      const run = spawnSync("git", args, { cwd: root, encoding: "utf8" });
      if (run.status !== 0) throw new Error(`git ${args.join(" ")} failed: ${run.stderr}`);
      return run.stdout;
    };
    git("init", "-q");
    for (const [path, text] of Object.entries(files)) {
      mkdirSync(join(root, path, ".."), { recursive: true });
      writeFileSync(join(root, path), text);
    }
    git("add", "-A");
    git(
      "-c",
      "user.name=test",
      "-c",
      "user.email=test@example.com",
      "-c",
      "commit.gpgsign=false",
      "commit",
      "-qm",
      "1",
    );
    return { root, git };
  }

  /** A script at `scratch/<name>` standing in for git: it runs `body` with `sh`. */
  function fakeGit(name: string, body: string): string {
    const path = join(scratch, name);
    writeFileSync(path, `#!/bin/sh\n${body}\n`);
    chmodSync(path, 0o755);
    return path;
  }

  /** The old path of each file a diff shows; git quotes a path holding a backslash, doubling it. */
  const changedFiles = (text: string) =>
    [...text.matchAll(/^diff --git (?:"a\/(.*?)"|a\/(.*?)) "?b\//gm)].map((match) =>
      match[1] === undefined ? match[2] : match[1].replace(/\\\\/g, "\\"),
    );

  test("reports gitUnavailable when the lookup finds no usable Git extension", async () => {
    for (const kind of ["gitUnavailable", "gitDisabled"] as const) {
      const reader = gitDiffReader(async () => ({ kind }), uri);
      expect(await reader.read([{ name: "app", path: scratch }], live)).toEqual({ kind: "gitUnavailable" });
    }
  });

  test("reports noRepository for a folder no open repository holds, asking with the folder's URI", async () => {
    const asked: string[] = [];
    const reader = gitDiffReader(
      found((folder) => {
        asked.push(folder.fsPath);
        return null;
      }),
      uri,
    );
    expect(await reader.read([{ name: "app", path: scratch }], live)).toEqual({
      kind: "read",
      folders: [{ kind: "noRepository" }],
    });
    expect(asked).toEqual([scratch]);
  });

  describe("against real git", () => {
    // [>]: Each folder a repository could name to read as a wildcard or pathspec magic, beside the path it would match.
    const folders = ["app*", "k[x]", "m?", ":e", ":(glob)d", "f\\g"];
    const siblings = ["app-private/secret.txt", "kx", "mz", "e/secret.txt", "d/secret.txt", "f/g/secret.txt"];
    const files = Object.fromEntries(
      [...folders.map((folder) => `${folder}/own.txt`), ...siblings, "packages/app/own.txt"].map((path) => [
        path,
        "one\n",
      ]),
    );
    const { root, git } = gitRepository("repo", files);
    for (const path of Object.keys(files)) writeFileSync(join(root, path), "two\n");
    const linked = join(scratch, "linked-app");
    symlinkSync(join(root, "packages", "app"), linked);
    const reader = gitDiffReader(
      found(() => repository(root)),
      uri,
    );

    test("diffs the root, a folder below it, and a linked folder against HEAD, staged and unstaged together", async () => {
      git("add", "packages/app/own.txt");
      writeFileSync(join(root, "packages", "app", "own.txt"), "three\n");
      const read = await reader.read(
        [
          { name: "repo", path: root },
          { name: "app", path: join(root, "packages", "app") },
          { name: "linked", path: linked },
        ],
        live,
      );
      if (read.kind !== "read") throw new Error(`unexpected ${read.kind}`);
      const [whole, app, link] = read.folders.map((folder) => (folder.kind === "diff" ? folder.text : ""));
      expect(changedFiles(whole!)).toEqual(Object.keys(files).toSorted());
      expect(changedFiles(app!)).toEqual(["packages/app/own.txt"]);
      expect(app).toContain("-one\n+three\n");
      expect(link).toBe(app);
    });

    test("diffs only the folder's own files, whatever wildcard, magic, or backslash its name holds", async () => {
      const read = await reader.read(
        folders.map((name) => ({ name, path: join(root, name) })),
        live,
      );
      if (read.kind !== "read") throw new Error(`unexpected ${read.kind}`);
      expect(read.folders.map((folder) => (folder.kind === "diff" ? changedFiles(folder.text) : folder))).toEqual(
        folders.map((folder) => [`${folder}/own.txt`]),
      );
    });
  });

  describe("PDFs", () => {
    const pdf = "%PDF-1.4 PDFSOURCE\n";
    const { root, git } = gitRepository("pdfs", {
      "top.pdf": pdf,
      "docs/upper.PDF": pdf,
      "docs/.pdf": pdf,
      "docs/gone.pdf": pdf,
      "docs/was.pdf": pdf,
      "docs/was.txt": "text\n",
      "docs/x.pdf/inside.txt": "one\n",
      "docs/notes.txt": "one\n",
      "other/far.pdf": pdf,
    });
    for (const path of ["top.pdf", "docs/upper.PDF", "docs/.pdf", "other/far.pdf"]) {
      writeFileSync(join(root, path), `${pdf}PDFSOURCE changed\n`);
    }
    writeFileSync(join(root, "docs/x.pdf/inside.txt"), "two\n");
    writeFileSync(join(root, "docs/notes.txt"), "two\n");
    git("rm", "-q", "docs/gone.pdf");
    git("mv", "docs/was.pdf", "docs/now.txt");
    git("mv", "docs/was.txt", "docs/now.pdf");
    writeFileSync(join(root, "docs/new.pdf"), pdf);
    git("add", "docs/new.pdf");

    test("leaves every PDF's contents out of @diff, names the folder's changed PDFs, and keeps other files", async () => {
      const reader = gitDiffReader(
        found(() => repository(root)),
        uri,
      );
      const read = await reader.read([{ name: "docs", path: join(root, "docs") }], live);
      if (read.kind !== "read" || read.folders[0]?.kind !== "diff") throw new Error("unexpected read");
      const { text } = read.folders[0];
      // [>]: A PDF renamed to `now.txt` is text by its name, so it diffs as a new file; the PDF it was is named.
      expect(changedFiles(text)).toEqual(["docs/notes.txt", "docs/now.txt", "docs/was.txt", "docs/x.pdf/inside.txt"]);
      expect(text.split("\n")[0]).toBe(
        noteLeftOutPdfs([
          "docs/.pdf",
          "docs/gone.pdf",
          "docs/new.pdf",
          "docs/now.pdf",
          "docs/upper.PDF",
          "docs/was.pdf",
        ]),
      );
      expect(text).not.toContain("PDFSOURCE changed");
    });

    test("reads the staged diff the commit message sends with every PDF left out, whatever the environment", async () => {
      const marker = join(scratch, "external-diff-ran");
      const saved = { ...process.env };
      // [>]: Each would undo the rule: literal pathspecs drop its magic, and an external diff prints anything.
      process.env.GIT_LITERAL_PATHSPECS = "1";
      process.env.GIT_EXTERNAL_DIFF = fakeGit("external-diff", `touch '${marker}'`);
      try {
        const text = await diffWithoutPdfs("git", root, ["--cached"], ".", live);
        expect(changedFiles(text)).toEqual(["docs/now.txt", "docs/was.txt"]);
        expect(text.split("\n")[0]).toBe(
          noteLeftOutPdfs(["docs/gone.pdf", "docs/new.pdf", "docs/now.pdf", "docs/was.pdf"]),
        );
        // [>]: Only `now.txt`, text by its name, holds PDF source; no file named `.pdf` shows any.
        expect(text.match(/PDFSOURCE/g)).toHaveLength(1);
        expect(text).toContain("+++ b/docs/now.txt\n@@ -0,0 +1 @@\n+%PDF-1.4 PDFSOURCE\n");
        expect(existsSync(marker)).toBe(false);
      } finally {
        process.env = saved;
      }
    });

    test("reads a change to PDFs alone as the note, never as no change", async () => {
      const only = gitRepository("pdf-only", { "a.pdf": pdf });
      writeFileSync(join(only.root, "a.pdf"), `${pdf}more\n`);
      expect(await diffWithoutPdfs("git", only.root, ["HEAD"], ":(literal).", live)).toBe(
        `${noteLeftOutPdfs(["a.pdf"])}\n`,
      );
      expect(await diffWithoutPdfs("git", only.root, ["--cached"], ".", live)).toBe("");
    });
  });

  test("shows a submodule as the commits it moved between and runs no textconv, whatever the repository configures", async () => {
    const { root, git } = gitRepository("configured", { "a.txt": "one\n", ".gitattributes": "*.txt diff=shout\n" });
    const inner = gitRepository("configured/sub", { "inner.txt": "inner\n", "inner.pdf": "%PDF-1.4 PDFSOURCE\n" });
    const commit = ["-c", "user.name=test", "-c", "user.email=test@example.com", "-c", "commit.gpgsign=false"];
    git("add", "sub");
    git(...commit, "commit", "-qm", "2");
    const before = inner.git("rev-parse", "HEAD").trim();
    writeFileSync(join(inner.root, "inner.txt"), "SUBMODULE TEXT\n");
    writeFileSync(join(inner.root, "inner.pdf"), "%PDF-1.4 PDFSOURCE changed\n");
    inner.git(...commit, "commit", "-qam", "2");
    const after = inner.git("rev-parse", "HEAD").trim();
    writeFileSync(join(root, "a.txt"), "two\n");
    // [>]: Harmless stand-ins for what a repository's own config can ask: the submodule's files in the diff, and a
    // program run on each `.txt` whose output replaces it.
    const marker = join(scratch, "textconv-ran");
    git("config", "diff.submodule", "diff");
    git("config", "diff.shout.textconv", fakeGit("textconv", `touch '${marker}'; sed 's/^/TEXTCONV /' "$1"`));
    git("add", "a.txt", "sub");
    // [>]: Plain `git diff` obeys both, so the fixture holds what the flags must override.
    const plain = git("diff", "--cached");
    expect(plain).toContain("SUBMODULE TEXT");
    expect(plain).toContain("TEXTCONV");
    rmSync(marker);

    for (const args of [["HEAD"], ["--cached"]]) {
      const text = await diffWithoutPdfs("git", root, args, ".", live);
      expect(changedFiles(text)).toEqual(["a.txt", "sub"]);
      expect(text).toContain("-one\n+two\n");
      expect(text).toContain(`-Subproject commit ${before}\n+Subproject commit ${after}\n`);
      for (const absent of ["SUBMODULE TEXT", "PDFSOURCE", "TEXTCONV", "inner"]) expect(text).not.toContain(absent);
    }
    expect(existsSync(marker)).toBe(false);
  });

  test("reads the patch, then the names, each git run asked for what the rule needs", async () => {
    const root = join(scratch, "order");
    mkdirSync(root);
    const log = join(scratch, "order.log");
    await diffWithoutPdfs(fakeGit("git-log", `echo "$*" >> '${log}'`), root, ["--cached"], ".", live);
    expect(readFileSync(log, "utf8").split("\n")).toEqual([
      "diff --no-ext-diff --no-textconv --submodule=short --no-color --cached -- . :(exclude,icase,glob)**/*.pdf",
      "diff --name-only -z --no-renames --cached -- .",
      "",
    ]);
  });

  test("ends git at once when the read is stopped, and says stopped rather than failed", async () => {
    const root = join(scratch, "slow");
    mkdirSync(root);
    const pids = join(scratch, "slow.pid");
    // [>]: `exec`, so the pid written is the one git's runner holds and kills.
    const gitPath = fakeGit("git-slow", `echo $$ > '${pids}'; exec sleep 30`);
    const stop = new AbortController();
    const reading = diffWithoutPdfs(gitPath, root, ["HEAD"], ".", stop.signal);
    while (!existsSync(pids)) await Bun.sleep(5);
    stop.abort();
    await expect(reading).rejects.toThrow("the diff read was stopped");
    const pid = Number(readFileSync(pids, "utf8"));
    await Bun.sleep(50);
    expect(() => process.kill(pid, 0)).toThrow();
    rmSync(pids);

    const halt = new AbortController();
    const reader = gitDiffReader(
      found(() => repository(root), gitPath),
      uri,
    );
    const read = reader.read([{ name: "slow", path: root }], halt.signal);
    while (!existsSync(pids)) await Bun.sleep(5);
    halt.abort();
    expect(await read).toEqual({ kind: "stopped" });
  });

  test("fails a list of changed files past its own cap", async () => {
    const root = join(scratch, "many");
    mkdirSync(root);
    const body = `case "$*" in *name-only*) head -c ${MAX_NAMES_BYTES + 1} /dev/zero | tr '\\0' x;; esac`;
    await expect(diffWithoutPdfs(fakeGit("git-many", body), root, ["HEAD"], ".", live)).rejects.toThrow(
      "the list of changed files is larger than 8 MiB",
    );
  });

  test("names at most 20 left-out PDFs, each in JSON quotes, and counts the rest", () => {
    const names = Array.from({ length: 22 }, (_, index) => `p${index}.pdf`);
    expect(noteLeftOutPdfs(['a "b".pdf', "c\nd.pdf"])).toBe(
      '[Changed PDF files left out of this diff, their contents never sent: "a \\"b\\".pdf", "c\\nd.pdf"]',
    );
    expect(noteLeftOutPdfs(names)).toEndWith('"p19.pdf" and 2 more]');
  });

  test("gives git's own stderr as a failed folder's cause, on one line, else the error's message", async () => {
    const root = join(scratch, "causes");
    mkdirSync(root);
    const scripts = [
      "echo \"fatal: bad revision 'HEAD'\" >&2; exit 128",
      "printf \"fatal: bad revision 'HEAD'\\r\\n\\nhint: commit first\\n\" >&2; exit 128",
    ];
    const read = (gitPath: string) =>
      gitDiffReader(
        found(() => repository(root), gitPath),
        uri,
      ).read([{ name: "causes", path: root }], live);
    expect(await read(fakeGit("git-fatal", scripts[0]!))).toEqual({
      kind: "read",
      folders: [{ kind: "failed", cause: "fatal: bad revision 'HEAD'" }],
    });
    expect(await read(fakeGit("git-hint", scripts[1]!))).toEqual({
      kind: "read",
      folders: [{ kind: "failed", cause: "fatal: bad revision 'HEAD' hint: commit first" }],
    });
    expect(await read(fakeGit("git-silent", "exit 1"))).toEqual({
      kind: "read",
      folders: [{ kind: "failed", cause: expect.not.stringMatching(/[\r\n]/) }],
    });
    expect(await read(join(scratch, "no-git"))).toEqual({
      kind: "read",
      folders: [{ kind: "failed", cause: expect.stringContaining("ENOENT") }],
    });
  });

  test("fails a diff whose output passes the cap rather than hold more", async () => {
    const root = join(scratch, "huge");
    mkdirSync(root);
    const gitPath = fakeGit("git-huge", `head -c ${MAX_DIFF_BYTES + 1} /dev/zero | tr '\\0' x`);
    await expect(diffWithoutPdfs(gitPath, root, ["HEAD"], ".", live)).rejects.toThrow("the diff is larger than 64 MiB");
  });

  test("reports a folder that no longer exists as failed, without running git", async () => {
    const ran = join(scratch, "ran");
    const gitPath = fakeGit("git-spy", `touch '${ran}'`);
    const read = await gitDiffReader(
      found(() => repository(scratch), gitPath),
      uri,
    ).read([{ name: "gone", path: join(scratch, "gone") }], live);
    expect(read).toMatchObject({
      kind: "read",
      folders: [{ kind: "failed", cause: expect.stringContaining("ENOENT") }],
    });
    expect(existsSync(ran)).toBe(false);
  });
});
