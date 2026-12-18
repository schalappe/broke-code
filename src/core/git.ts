/**
 * @module git
 * The built-in Git extension's API (`vscode.git`, version 1), looked up at each use, never declared as a dependency
 * (ADR 0004): the availability checks, the wait for its repositories, the `@diff` port's per-folder diff, and
 * `diffWithoutPdfs`, the one way a diff bound for a provider is read. The host passes the extension and builds URIs
 * (`src/extension/git.ts`), so everything here is tested without `vscode`.
 */
import { execFile } from "node:child_process";
import { realpath } from "node:fs/promises";
import { relative, sep } from "node:path";
import type { DiffReader, FolderDiff } from "./diff";
import { isPdfPath, type WorkspaceRoot } from "./workspaceFiles";

/** How long a lookup waits for the Git extension to finish opening the workspace's repositories. */
export const GIT_INIT_TIMEOUT_MS = 10_000;

// [>]: The few members used, typed structurally from microsoft/vscode `extensions/git/src/api/git.d.ts` (API 1)
// instead of copying that file. The exports are checked at run time, since nothing pins the Git extension's version.
type GitState = "uninitialized" | "initialized";

/** The members of a `vscode.Uri` used here; the host's URIs have them. */
export type GitUri = { readonly fsPath: string; toString(): string };

export type GitRepository = {
  readonly rootUri: GitUri;
  readonly inputBox: { value: string };
};

export type GitApi = {
  /** The git the Git extension found and runs, honoring `git.path`; `diffWithoutPdfs` runs it too. */
  readonly git: { readonly path: string };
  readonly state: GitState;
  onDidChangeState(listener: (state: GitState) => void): { dispose(): void };
  readonly repositories: readonly GitRepository[];
  /** The open repository holding `uri`, the deepest one winning; `null` when none does. */
  getRepository(uri: GitUri): GitRepository | null;
};

type GitExtension = { readonly enabled: boolean; getAPI(version: 1): GitApi };

/** The members of `vscode.Extension` used here: the host passes `vscode.extensions.getExtension("vscode.git")`. */
export type ExtensionHandle = {
  readonly isActive: boolean;
  readonly exports: unknown;
  activate(): PromiseLike<unknown>;
};

/**
 * `found`: the API, once it has opened the workspace's repositories or the wait timed out. `gitUnavailable`: no Git
 * extension, one that fails to activate, or exports of another shape. `gitDisabled`: `git.enabled` off, or git not
 * found.
 */
export type GitLookup = { kind: "found"; api: GitApi } | { kind: "gitUnavailable" } | { kind: "gitDisabled" };

/**
 * Look the Git API up in `extension`, the Git extension or `undefined` when it is not installed. While the API is
 * `uninitialized` its repository list is empty, so the lookup waits for `initialized`, at most `timeoutMs`, then goes
 * on with the repositories opened so far. Never rejects.
 */
export async function lookUpGit(
  extension: ExtensionHandle | undefined,
  timeoutMs: number = GIT_INIT_TIMEOUT_MS,
): Promise<GitLookup> {
  if (!extension) return { kind: "gitUnavailable" };
  let exports: unknown;
  try {
    exports = extension.isActive ? extension.exports : await extension.activate();
  } catch (error) {
    console.error("broke-code: the Git extension did not activate", error);
    return { kind: "gitUnavailable" };
  }
  if (!isGitExtension(exports)) return { kind: "gitUnavailable" };
  if (!exports.enabled) return { kind: "gitDisabled" };
  let api: GitApi;
  try {
    api = exports.getAPI(1);
  } catch {
    // [>]: `getAPI` throws when git is disabled or not found; `enabled` may have changed since the check above.
    return { kind: "gitDisabled" };
  }
  if (!isGitApi(api)) return { kind: "gitUnavailable" };
  await initialized(api, timeoutMs);
  return { kind: "found", api };
}

function isGitExtension(value: unknown): value is GitExtension {
  if (typeof value !== "object" || value === null) return false;
  const candidate = value as Partial<GitExtension>;
  return typeof candidate.enabled === "boolean" && typeof candidate.getAPI === "function";
}

function isGitApi(value: unknown): value is GitApi {
  if (typeof value !== "object" || value === null) return false;
  const candidate = value as Partial<GitApi>;
  return (
    typeof candidate.git?.path === "string" &&
    typeof candidate.state === "string" &&
    typeof candidate.onDidChangeState === "function" &&
    Array.isArray(candidate.repositories) &&
    typeof candidate.getRepository === "function"
  );
}

/** Settles once `api` is `initialized`, or after `timeoutMs`. */
function initialized(api: GitApi, timeoutMs: number): Promise<void> {
  if (api.state === "initialized") return Promise.resolve();
  return new Promise((resolve) => {
    const done = () => {
      clearTimeout(timer);
      listener.dispose();
      resolve();
    };
    const timer = setTimeout(done, timeoutMs);
    const listener = api.onDidChangeState((state) => {
      if (state === "initialized") done();
    });
  });
}

/**
 * The `@diff` port over `lookUp` (the host's `lookUpGit`): for each workspace folder, the diff of its tracked files
 * against `HEAD` in the repository holding it, `toUri` turning the folder's path into the URI `getRepository` takes.
 * `gitUnavailable` for a missing or disabled Git extension, which the commit message command tells apart.
 */
export function gitDiffReader(lookUp: () => Promise<GitLookup>, toUri: (path: string) => GitUri): DiffReader {
  return {
    read: async (roots) => {
      const git = await lookUp();
      if (git.kind !== "found") return { kind: "gitUnavailable" };
      const folders = await Promise.all(roots.map((root) => folderDiff(git.api, root, toUri)));
      return { kind: "read", folders };
    },
  };
}

/**
 * `diffWithoutPdfs` against `HEAD`, staged and unstaged together, of the folder `root` in the repository holding it. The
 * folder goes as a path relative to the repository's real root, `.` for the root itself.
 */
async function folderDiff(api: GitApi, root: WorkspaceRoot, toUri: (path: string) => GitUri): Promise<FolderDiff> {
  const repository = api.getRepository(toUri(root.path));
  if (!repository) return { kind: "noRepository" };
  try {
    const [repositoryRoot, folder] = await Promise.all([realpath(repository.rootUri.fsPath), realpath(root.path)]);
    const path = (relative(repositoryRoot, folder) || ".").split(sep).join("/");
    // [!]: `:(literal)`: a repository can name a folder `app*`, `[x]`, `?`, or `:e`, which git would otherwise read as a
    // wildcard or pathspec magic matching paths outside the folder, such as `app-private`.
    return { kind: "diff", text: await diffWithoutPdfs(api.git.path, repositoryRoot, ["HEAD"], `:(literal)${path}`) };
  } catch (error) {
    return { kind: "failed", cause: gitErrorCause(error) };
  }
}

/**
 * Why a git call failed, on one line, since the notice that quotes it is one line: git's own message from the error's
 * `stderr` (`runGit` puts it there), such as `fatal: bad revision 'HEAD'` in a repository without a commit, else the
 * error's message, its line breaks becoming single spaces.
 */
function gitErrorCause(error: unknown): string {
  const stderr = typeof error === "object" && error !== null && "stderr" in error ? error.stderr : undefined;
  const said = typeof stderr === "string" && stderr.trim() !== "" ? stderr : undefined;
  const text = said ?? (error instanceof Error ? error.message : String(error));
  return text.trim().replace(/\s*[\r\n]+\s*/g, " ");
}

/**
 * The pathspec that leaves out every path whose name ends with `.pdf`, in any case and at any depth, a file named
 * `.pdf` included. `glob`: its `*` never crosses a `/`, so the files of a folder named `x.pdf` stay in.
 */
export const NO_PDF_PATHSPEC = ":(exclude,icase,glob)**/*.pdf";
/** Bytes of git output a diff read keeps; past them the read fails rather than hold more in memory. */
export const MAX_DIFF_BYTES = 64 * 1024 * 1024;
/** Names of left-out PDFs the note lists; the rest are counted. */
const MAX_NOTED_PDFS = 20;
/** Environment variables that would turn `NO_PDF_PATHSPEC`'s magic off or change how git reads it. */
const PATHSPEC_ENV = ["GIT_LITERAL_PATHSPECS", "GIT_GLOB_PATHSPECS", "GIT_NOGLOB_PATHSPECS", "GIT_ICASE_PATHSPECS"];

/**
 * `git diff <args> -- <scope>` in the repository at `root` with `git`, the Git extension's git, every PDF left out by
 * `NO_PDF_PATHSPEC`, led by a note naming the changed PDFs left out (`noteLeftOutPdfs`); empty when neither has
 * anything. The one reader of a diff bound for a provider (`@diff`, the commit message): a PDF's bytes never reach the
 * provider through a diff, whatever git would print for them. A file is a PDF by its name, as everywhere else, so a
 * PDF renamed to `x.txt` diffs as text, and a rename into or out of `.pdf` shows only its other side. Rejects as
 * `execFile` does, `stderr` on the error, or past `MAX_DIFF_BYTES` of output.
 */
export async function diffWithoutPdfs(
  git: string,
  root: string,
  args: readonly string[],
  scope: string,
): Promise<string> {
  // [>]: `--no-ext-diff`: a configured external diff would print something other than a patch, and run a program.
  const patch = runGit(git, root, ["diff", "--no-ext-diff", "--no-color", ...args, "--", scope, NO_PDF_PATHSPEC]);
  // [>]: `--no-renames`: a PDF renamed to `x.txt` is named as the PDF it was, not hidden in the rename.
  const names = runGit(git, root, ["diff", "--name-only", "-z", "--no-renames", ...args, "--", scope]);
  const [text, listed] = await Promise.all([patch, names]);
  const pdfs = listed.split("\0").filter((name) => name !== "" && isPdfPath(name));
  return pdfs.length === 0 ? text : `${noteLeftOutPdfs(pdfs)}\n${text}`;
}

/** One line naming the changed `pdfs` left out of a diff, each in JSON quotes, the first `MAX_NOTED_PDFS` of them. */
export function noteLeftOutPdfs(pdfs: readonly string[]): string {
  const named = pdfs.slice(0, MAX_NOTED_PDFS).map((name) => JSON.stringify(name));
  const more = pdfs.length > MAX_NOTED_PDFS ? ` and ${pdfs.length - MAX_NOTED_PDFS} more` : "";
  return `[Changed PDF files left out of this diff, their contents never sent: ${named.join(", ")}${more}]`;
}

/**
 * The stdout of `git <args>` run in `cwd`, never through a shell. `GIT_OPTIONAL_LOCKS=0` keeps git from refreshing the
 * index the Source Control view also writes; the pathspec variables are dropped so the PDF rule always applies.
 */
function runGit(git: string, cwd: string, args: readonly string[]): Promise<string> {
  const env: NodeJS.ProcessEnv = { ...process.env, GIT_OPTIONAL_LOCKS: "0" };
  for (const name of PATHSPEC_ENV) delete env[name];
  return new Promise((resolve, reject) => {
    execFile(git, args, { cwd, env, encoding: "utf8", maxBuffer: MAX_DIFF_BYTES }, (error, stdout, stderr) => {
      if (error === null) return resolve(stdout);
      if (error.code === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER") {
        return reject(new Error(`the diff is larger than ${MAX_DIFF_BYTES / 1024 / 1024} MiB`));
      }
      // [>]: As the Git extension's `GitError` does, so the cause is git's own words (`gitErrorCause`).
      reject(Object.assign(error, { stderr }));
    });
  });
}
