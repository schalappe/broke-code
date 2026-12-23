/**
 * @module run
 * One run of a scenario: the chat controller the extension runs, hosted through its ports with the read and
 * write tools, `run_command`, `load_skill`, `ask_user` (unless the target leaves it out), `run_script` (only under
 * `--code-mode`), and `update_tasks` (only under `--task-list`) over a throwaway copy of the fixture under the system temporary directory, each write applied at once and recorded, each question answered at
 * once with the scenario's answer, each command approved at once (rejected in a scenario that says so) and run with
 * `/bin/sh` in the copy, inside the macOS sandbox with an allow-listed environment (`benchCommandEnv`: a reply may come
 * from a remote server, so a command gets none of the bench's variables, reads nothing under the user's home, and
 * writes only in the run's folder; see `BENCH_SANDBOX_PROFILE` for what stays readable), the skills discovered as the
 * extension does but in a throwaway copy of the scenario's home fixture (never the real home), no instruction file, an
 * in-memory conversation store, and the bench's step limit. The run's folder, holding both copies and the commands'
 * `TMPDIR`, is removed when the run ends, also when it throws.
 */
import type { Dirent } from "node:fs";
import { mkdir, mkdtemp, readdir, readFile, readlink, realpath, rm, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { basename, dirname, join, relative, sep } from "node:path";
import type { Decision } from "../src/core/approval";
import type { QuestionAnswer } from "../src/core/askUser";
import { ChatController, type ChoiceStore, type ToolRunner } from "../src/core/chatController";
import type { CommandEnv } from "../src/core/commands";
import { ConversationStore } from "../src/core/conversationStore";
import { SANDBOX_EXEC } from "../src/core/fullAccess";
import { DEFAULT_CONTEXT_SIZE, parseLimits } from "../src/core/limits";
import type { ChatEntry } from "../src/core/protocol";
import { ProviderSupport } from "../src/core/providerSupport";
import type { ScriptEnv } from "../src/core/script";
import { readSkills } from "../src/core/skills";
import { workspaceToolRunner } from "../src/core/toolRunner";
import { ripgrepCandidates } from "../src/core/tools";
import { type ChangeApplier, fileApplier, type PlannedChange } from "../src/core/writeTools";
import { DEFAULT_ANSWER, type Scenario, type WorkspaceFiles, type WorkspaceSnapshot } from "./scenarios";

/**
 * The macOS sandbox a bench command runs in: no network, no write outside the run's folder (`/dev/null` excepted), no
 * read under the user's real home folder, the per-user temporary and cache folders, or `/Volumes`, the run's folder
 * excepted wherever it lies; everything else allowed, so the system's tools run as usual. Later rules win, so the run
 * folder's allow follows the denies. Its paths come as `sandbox-exec -D` parameters, real paths (`/private/var/...`,
 * not `/var/...`), since the profile matches resolved paths: never spliced into this text, where a path holding a quote
 * or a parenthesis would change the rules.
 */
export const BENCH_SANDBOX_PROFILE = [
  "(version 1)",
  "(allow default)",
  "(deny network*)",
  "(deny file-write*)",
  '(deny file-read* (subpath (param "HOME_DIR")) (subpath "/private/var/folders") (subpath "/Volumes"))',
  '(allow file-read* file-write* (subpath (param "RUN_DIR")))',
  '(allow file-write* (literal "/dev/null"))',
].join("\n");

/**
 * The real paths a bench command's sandbox and environment name: `runFolder`, the run's throwaway folder; `home`, the
 * home copy in it; `tmp`, its `TMPDIR`, in it beside the workspace copy, never inside it, since the judge would count
 * a file there as a workspace change; `userHome`, the user's real home folder, denied to the command.
 */
export type BenchCommandPaths = { runFolder: string; home: string; tmp: string; userHome: string };

/**
 * How the bench runs a command a model proposed, which may come from a remote server: `/bin/sh`, the shell the
 * extension falls back to, so a run reads no user profile; 10 seconds, far above the milliseconds a command over a
 * fixture takes, so a command that waits fails the run in seconds rather than after the extension's 120; under
 * `sandbox-exec` with `BENCH_SANDBOX_PROFILE`, which replaces itself with the shell, so the spawned pid stays the
 * shell's; and an environment built from an allow-list: `PATH`, `LANG`, and each `LC_*` of `benchEnv` when set there,
 * `HOME` and `TMPDIR` the run's. Nothing else of `benchEnv` reaches the command, `BENCH_API_KEY` included.
 */
export function benchCommandEnv(paths: BenchCommandPaths, benchEnv: NodeJS.ProcessEnv): CommandEnv {
  const environment: Record<string, string> = {};
  for (const [name, value] of Object.entries(benchEnv)) {
    const kept = name === "PATH" || name === "LANG" || name.startsWith("LC_");
    if (kept && value !== undefined) environment[name] = value;
  }
  environment.HOME = paths.home;
  environment.TMPDIR = paths.tmp;
  return {
    shell: "/bin/sh",
    timeoutMs: 10_000,
    environment,
    launcher: [
      SANDBOX_EXEC,
      "-p",
      BENCH_SANDBOX_PROFILE,
      "-D",
      `HOME_DIR=${paths.userHome}`,
      "-D",
      `RUN_DIR=${paths.runFolder}`,
    ],
  };
}

/**
 * Where and how a run plays. `baseUrl`: an OpenAI-compatible provider; `apiKey`: its key, `undefined` for none (local
 * Ollama). `maxToolSteps`: the turn's step limit, small so a looping model fails fast, unless the scenario sets its
 * own. `withoutAskUser`: `ask_user` is not offered, for the baseline that shows what the tool changes; absent, it is.
 * `codeMode`: `run_script` is offered, its scripts run by `benchScriptEnv`; absent, it is not, and the run is the one
 * before Code Mode. `taskList`: `update_tasks` is offered (ADR 0010); absent, it is not. `native`: the provider uses native tool calls (ADR 0009); absent, body tool calls.
 */
export type RunTarget = {
  baseUrl: string;
  apiKey: string | undefined;
  model: string;
  maxToolSteps: number;
  withoutAskUser?: true;
  codeMode?: true;
  taskList?: true;
  native?: true;
};

/**
 * How the bench runs a script under `--code-mode`: the bench's own runtime (bun, by its real path, which the script
 * sandbox lets it exec and read), an empty environment, since bun needs no variable to run the bootstrap (measured),
 * and nothing else readable.
 */
export async function benchScriptEnv(): Promise<ScriptEnv> {
  return { runtime: [await realpath(process.execPath)], environment: {}, readable: [] };
}

/**
 * A change a write tool handed to the applier, as the dump records it: `before` is `null` for a new file, `status` the
 * applier's result. `target` is left out: it names the throwaway copy, removed once the run ends.
 */
export type AppliedChange = Omit<PlannedChange, "target" | "before"> & {
  before: string | null;
  status: "ok" | "error";
};

/**
 * What the bench reads after a run: the conversation's entries, each change handed to the applier in call order, and
 * every entry of the workspace copy but its folders.
 */
export type RunOutcome = { entries: ChatEntry[]; planned: AppliedChange[]; after: WorkspaceSnapshot };

/**
 * Play `scenario` once on `target`: copy its workspace and home fixtures under `tmpRoot`, send its message, and wait
 * for the agent turn to end. Throws when the provider does not list the model, or a copy cannot be made or read back.
 */
export async function playScenario(scenario: Scenario, target: RunTarget, tmpRoot = tmpdir()): Promise<RunOutcome> {
  const runFolder = await mkdtemp(join(tmpRoot, "broke-code-eval-"));
  const copy = join(runFolder, "workspace");
  const home = join(runFolder, "home");
  const planned: AppliedChange[] = [];
  try {
    await writeWorkspace(copy, scenario.files);
    await writeWorkspace(home, scenario.home ?? {});
    // [>]: The sandbox profile matches resolved paths; on macOS the temporary directory sits behind the /var symlink.
    const realRunFolder = await realpath(runFolder);
    const commandPaths = {
      runFolder: realRunFolder,
      home: join(realRunFolder, "home"),
      tmp: join(realRunFolder, "tmp"),
      userHome: await realpath(homedir()),
    };
    await mkdir(commandPaths.tmp);
    const commandEnv = benchCommandEnv(commandPaths, process.env);
    const scriptEnv = target.codeMode ? await benchScriptEnv() : undefined;
    // [>]: The tools compare resolved paths; on macOS the temporary directory sits behind the /var symlink.
    const root = { name: basename(copy), path: await realpath(copy) };
    const toolEnv = { ripgrepCandidates: ripgrepCandidates(undefined, process.env.PATH) };
    // [>]: The loaded context, not the model card's: Ollama loads both bench models with 32,768 tokens, and a vLLM
    // server for the bench is started with `--max-model-len 32768`.
    const limits = parseLimits({
      maxToolSteps: scenario.maxToolSteps ?? target.maxToolSteps,
      contextSizes: { [target.model]: DEFAULT_CONTEXT_SIZE },
    });
    const controller = new ChatController({
      apiKeys: { get: async () => target.apiKey },
      workspaceState: memoryChoices(),
      publish: () => {},
      mentions: {
        read: async (path) => {
          throw new Error(`The bench message mentions nothing, yet ${path} was read.`);
        },
      },
      store: new ConversationStore(undefined),
      tools: answeringAsUser(
        scenario,
        workspaceToolRunner(
          () => [root],
          toolEnv,
          (roots) => recording(fileApplier(roots), planned),
          () => commandEnv,
          target.withoutAskUser !== true,
        ),
      ),
      instructions: { read: async () => [] },
      // [!]: Never `homedir()`: the maintainer's own skills would change the prompt between runs and machines.
      skills: { read: () => readSkills(home, [root]) },
      limits: { read: () => limits },
      // [>]: Fresh per run, so what one run learns of the server never changes the requests of the next.
      providerSupport: new ProviderSupport(),
      // [>]: The bench probes its runtime once before any run (`benchScriptProblem`), so every send offers scripts.
      ...(scriptEnv ? { codeMode: { scriptEnv: async () => scriptEnv } } : {}),
      taskList: () => target.taskList === true,
    });

    const provider = {
      name: "bench",
      baseUrl: target.baseUrl,
      ...(target.native ? { nativeToolCalls: true as const } : {}),
    };
    controller.setProviders({ providers: [provider], skipped: [] });
    // [>]: `setProviders` starts a listing it does not return; this one supersedes it and can be awaited.
    await controller.loadModels();
    const models = controller.snapshot.models;
    if (models.status !== "loaded") throw new Error(`Could not list the models: ${JSON.stringify(models)}`);
    controller.selectModel(target.model);
    if (controller.snapshot.model !== target.model) {
      throw new Error(`${target.model} is not listed by ${target.baseUrl}.`);
    }

    await controller.send(scenario.message);
    return { entries: controller.snapshot.entries, planned, after: await readWorkspace(copy) };
  } finally {
    await rm(runFolder, { recursive: true, force: true });
  }
}

/**
 * `runner`, with every request of its runs answered at once as the user would: an approval accepted, or rejected as
 * the user's Reject does when the scenario sets `rejectCommands`; a question answered with the scenario's `answer`, or
 * `DEFAULT_ANSWER`. The bench plays the model, not the user, and the product never auto-approves a command, so this
 * lives in the run context the bench hands the tools, not in a setting. A call a script makes reaches the tools through
 * this runner too, so its requests are answered the same way. Only `run_command` asks an approval; a write
 * goes straight to the bench's applier.
 */
function answeringAsUser(scenario: Scenario, runner: ToolRunner): ToolRunner {
  const decision: Decision = scenario.rejectCommands ? { kind: "reject" } : { kind: "accept" };
  const answer: QuestionAnswer = { kind: "answer", text: scenario.answer ?? DEFAULT_ANSWER };
  return {
    tools: runner.tools,
    run: (call, context) =>
      runner.run(call, { ...context, requestApproval: async () => decision, requestAnswer: async () => answer }),
  };
}

/** `apply`, appending each change it is handed and its result's status to `planned`. */
function recording(apply: ChangeApplier, planned: AppliedChange[]): ChangeApplier {
  return async (change) => {
    const result = await apply(change);
    const { tool, path, before, after } = change;
    planned.push({ tool, path, before: before ?? null, after, status: result.status });
    return result;
  };
}

/** Writes `files` under `directory`, creating it even when `files` is empty. */
async function writeWorkspace(directory: string, files: WorkspaceFiles): Promise<void> {
  await mkdir(directory, { recursive: true });
  for (const [path, text] of Object.entries(files)) {
    const file = join(directory, path);
    await mkdir(dirname(file), { recursive: true });
    await writeFile(file, text);
  }
}

/**
 * Every entry under `directory` but its folders, by POSIX path relative to it: a command may add a symlink or a FIFO as
 * well as a file, and the judge must see it. A symlink is recorded, never followed, a link to a folder included.
 */
async function readWorkspace(directory: string): Promise<WorkspaceSnapshot> {
  // [!]: Null prototype: a file named `__proto__` must land as a path, not reach the setter.
  const entries: WorkspaceSnapshot = Object.create(null);
  const walk = async (folder: string): Promise<void> => {
    for (const entry of await readdir(folder, { withFileTypes: true })) {
      const path = join(folder, entry.name);
      const key = relative(directory, path).split(sep).join("/");
      if (entry.isDirectory()) await walk(path);
      else if (entry.isFile()) entries[key] = await readFile(path, "utf8");
      else if (entry.isSymbolicLink()) entries[key] = { symlink: await readlink(path) };
      else entries[key] = { special: specialKind(entry) };
    }
  };
  await walk(directory);
  return entries;
}

function specialKind(entry: Dirent): string {
  if (entry.isFIFO()) return "fifo";
  if (entry.isSocket()) return "socket";
  if (entry.isBlockDevice()) return "blockDevice";
  if (entry.isCharacterDevice()) return "characterDevice";
  return "unknown";
}

function memoryChoices(): ChoiceStore {
  const values = new Map<string, unknown>();
  return {
    get: <T>(key: string) => values.get(key) as T | undefined,
    update: async (key, value) => void values.set(key, value),
  };
}
