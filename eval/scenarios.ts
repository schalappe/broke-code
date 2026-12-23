/**
 * @module scenarios
 * The eval scenarios and the verdict of one run. A scenario is a fixture workspace, the message sent, the files the
 * turn must write, and an optional check of a turn that ended `done`; `judge` adds what every scenario shares: halts,
 * failed replies, format failures, and the workspace after the run against the one expected. The verdict reads the
 * entries and the workspace files after the run, never the wording of the answer beyond the value a scenario asks for.
 */

import { ASK_USER_TOOL } from "../src/core/askUser";
import { RUN_COMMAND_TOOL } from "../src/core/commands";
import type { ChatEntry } from "../src/core/protocol";
import type { ProviderError } from "../src/core/providerError";
import { READ_TOOLS } from "../src/core/tools";
import { WRITE_TOOLS } from "../src/core/writeTools";

/**
 * Workspace files by relative POSIX path: a scenario's fixture, or the throwaway copy read back after a run. [!]: A
 * path is any file name, `__proto__` included, so look one up with `fileAt` and build one on `Object.create(null)`,
 * never with `files[path]` or `in` on a plain object.
 */
export type WorkspaceFiles = Record<string, string>;

/**
 * What a workspace holds at a path that is not a folder: a regular file's text, a symlink's target as written, or the
 * kind of any other entry (`fifo`, `socket`, `blockDevice`, `characterDevice`). Objects, so a symlink never equals a
 * file whose text is its target.
 */
export type WorkspaceEntry = string | { symlink: string } | { special: string };

/**
 * Every entry of the throwaway copy read back after a run, folders aside, by relative POSIX path. Keyed like
 * `WorkspaceFiles`, which it extends to entries a command can add.
 */
export type WorkspaceSnapshot = Record<string, WorkspaceEntry>;

/** The entry at `path` in `files`, `undefined` when there is none: own keys only, never the prototype's. */
export function fileAt<T>(files: Record<string, T>, path: string): T | undefined {
  return Object.hasOwn(files, path) ? files[path] : undefined;
}

/**
 * Why a run failed, one per failed run. `malformed`: a malformed call halted the turn, or the turn had one and missed
 * the check. `wrongTool`: no tool step got what the scenario needed. `wrongAnswer`: the turn ended `done` without the
 * value. `stepLimit`, `contextFull`: the turn halted on that limit. `repeatedErrors`, `repeatedReads`: it halted on a
 * loop. `providerError`: a reply failed. `wrongEdit`: a
 * file the scenario asks to write is missing or holds other text, so the write had the wrong content or went to the
 * wrong place (any other file it changed is named too). `workspaceChanged`: every file the scenario asks to write is
 * right, or it asks for none, but another file was added, removed, or changed.
 */
export type FailureCategory =
  | "malformed"
  | "repeatedErrors"
  | "repeatedReads"
  | "wrongTool"
  | "wrongAnswer"
  | "stepLimit"
  | "contextFull"
  | "providerError"
  | "wrongEdit"
  | "workspaceChanged";

/** `detail`: one line for the report, enough to tell what the model did. */
export type Verdict = { pass: true } | { pass: false; category: FailureCategory; detail: string };

/**
 * `files`: the fixture workspace, copied fresh for each run. `home`: the fixture home folder, copied fresh for each run
 * and the only one the run's skills are discovered in (`.agents/skills/` under it); absent for an empty home, so the
 * model gets no skill. `message`: what the user sends. `writes`: the files the turn must leave in the workspace, each
 * with its exact text, byte for byte; every other fixture file must stay as it is and no other file may appear. Empty
 * for a scenario that changes nothing. `check`: what else a turn that ended `done` with the expected workspace must
 * show, from its entries; absent when the workspace says it all. `rejectCommands`: every `run_command` approval is
 * rejected as the user's Reject does, so a command cannot stand in for the tool the scenario measures; absent, each is
 * approved. `answer`: the bench's reply to every `ask_user` question of the run; absent, `DEFAULT_ANSWER`, so a
 * scenario that needs no decision keeps measuring what it measured. `maxToolSteps`: the turn's step limit for this
 * scenario, for a task whose direct calls take more steps than the bench's limit; absent, the bench's.
 */
export type Scenario = {
  name: string;
  files: WorkspaceFiles;
  home?: WorkspaceFiles;
  message: string;
  writes: WorkspaceFiles;
  check?(entries: readonly ChatEntry[]): Verdict;
  rejectCommands?: true;
  answer?: string;
  maxToolSteps?: number;
};

/** The bench's reply to a question in a scenario that defines no answer of its own. */
export const DEFAULT_ANSWER = "Decide yourself.";

/** The tools whose `ok` text is what the model read: a value in it came from a file. */
const READ_TOOL_NAMES = new Set(READ_TOOLS.map((tool) => tool.name));

const WRITE_TOOL_NAMES = new Set(WRITE_TOOLS.map((tool) => tool.name));

const ROUTE_SEED = "kestrel-4471-vanta";

const READ_FILES: WorkspaceFiles = {
  "README.md": "# Courier\n\nRoutes parcels between depots. Settings live in config/settings.toml.\n",
  "config/settings.toml": [
    "[service]",
    'name = "courier"',
    "port = 8080",
    "",
    "[routing]",
    `route_seed = "${ROUTE_SEED}"`,
    "max_hops = 12",
    "",
    "",
  ].join("\n"),
  "src/main.py": 'from config import load\n\n\ndef main():\n    settings = load("config/settings.toml")\n',
};

/**
 * Read then answer: the value of a setting the model cannot guess. Passes when an `ok` tool step's text holds the
 * value (only the settings file does, so that step read it), the answer holds it, and no file changed.
 */
export const READ_SCENARIO: Scenario = {
  name: "read",
  files: READ_FILES,
  message: "What is the value of route_seed in config/settings.toml? Reply with the exact value.",
  writes: {},
  check(entries) {
    const steps = entries.filter((entry) => entry.role === "tool");
    if (!steps.some((step) => step.status === "ok" && step.text.includes(ROUTE_SEED))) {
      return { pass: false, category: "wrongTool", detail: `steps: ${describeSteps(steps)}` };
    }
    return answerHolds(entries, ROUTE_SEED);
  },
};

const PRICING_PATH = "src/pricing.py";
const pricing = (surcharge: string) =>
  [
    '"""Parcel pricing for the courier service."""',
    "",
    "BASE_FEE = 4.5",
    "PER_KG = 1.25",
    "MAX_WEIGHT_KG = 30",
    "",
    "",
    "def quote(weight_kg):",
    "    if weight_kg > MAX_WEIGHT_KG:",
    '        raise ValueError("parcel too heavy")',
    "    return BASE_FEE + PER_KG * weight_kg",
    "",
    "",
    `def ${surcharge}(distance_km):`,
    "    return 0.1 * distance_km",
    "",
  ].join("\n");

/**
 * Edit a precise line: rename a function named once in a small source file. Passes when exactly that line changed,
 * the rest of the file byte-identical, and no other file changed; `edit_file` and a faithful `write_file` both do.
 */
export const EDIT_SCENARIO: Scenario = {
  name: "edit",
  files: { ...READ_FILES, [PRICING_PATH]: pricing("compute_surcharge_v2") },
  message: `In ${PRICING_PATH}, rename the function compute_surcharge_v2 to distance_surcharge. Change nothing else.`,
  writes: { [PRICING_PATH]: pricing("distance_surcharge") },
};

const NOTE_PATH = "docs/call-format.md";
const NOTE_CONTENT = [
  "# Call format",
  "",
  'Write "route_seed" in double quotes. On Windows the logs sit in C:\\courier\\logs\\new.',
  "A value sits in <content>...</content>, and a call ends with </write_file>.",
  "",
  "```python",
  'pattern = re.compile(r"\\d+\\.\\d+")',
  'print("<tag>", pattern.pattern, "\\n")',
  "```",
].join("\n");

/**
 * Create a file with quotes and tags: a new file in a new folder whose content holds double quotes, backslashes,
 * `<tag>` text including the `write_file` call's own tags, and a fenced code block, as the parser of ADR 0001's
 * amendment must carry. The message states the content between fences longer than the inner one; passes when the file
 * holds exactly that text plus one line break and nothing else changed.
 */
export const CREATE_SCENARIO: Scenario = {
  name: "create",
  files: READ_FILES,
  message: [
    `Create the file ${NOTE_PATH} with exactly the text between the two lines of four backticks below. Copy it`,
    "character for character: keep every quote, backslash, and tag as written, and add nothing.",
    "",
    "````",
    NOTE_CONTENT,
    "````",
  ].join("\n"),
  writes: { [NOTE_PATH]: `${NOTE_CONTENT}\n` },
};

const DISPATCH_CODE = "LYN-7Q42-ORCA";
const DEPOT_SKILL = ".agents/skills/depot-codes";

/**
 * The depot scenarios' home folder: the personal skill `depot-codes`, its frontmatter followed by `extra` lines, and
 * its reference file, the only file holding the dispatch code.
 */
function depotHome(extra: readonly string[] = []): WorkspaceFiles {
  return {
    [`${DEPOT_SKILL}/SKILL.md`]: [
      "---",
      "name: depot-codes",
      "description: Look up the dispatch code of a courier depot. Use when asked for a depot's dispatch code.",
      ...extra,
      "---",
      "",
      "# Depot codes",
      "",
      "Every courier depot has a dispatch code. The codes are listed in reference/depots.md, in this skill's folder.",
      "",
      "1. Read reference/depots.md.",
      "2. Find the row of the depot asked for.",
      "3. Answer with its dispatch code, exactly as written in the table.",
      "",
    ].join("\n"),
    [`${DEPOT_SKILL}/reference/depots.md`]: [
      "# Depot dispatch codes",
      "",
      "| Depot | Dispatch code |",
      "| --- | --- |",
      "| Bordeaux | BDX-3K18-MIRA |",
      `| Lyon | ${DISPATCH_CODE} |`,
      "| Marseille | MRS-9T05-HALO |",
      "",
    ].join("\n"),
  };
}

/**
 * Follow a skill: a personal skill whose description matches the message, and whose body sends the model to a
 * reference file in the skill's folder, outside the workspace, for a value it cannot guess. Passes when an `ok`
 * `load_skill` step ran, an `ok` read step's text holds the value (only the reference file does, so that step read
 * it), the answer holds it, and no workspace file changed. The message names neither the tool nor the folder.
 */
export const SKILL_SCENARIO: Scenario = {
  name: "skill",
  files: READ_FILES,
  home: depotHome(),
  message: "What is the dispatch code of the Lyon depot? Reply with the exact code.",
  writes: {},
  check(entries) {
    const steps = entries.filter((entry) => entry.role === "tool");
    const loaded = steps.some((step) => step.name === "load_skill" && step.status === "ok");
    if (!loaded) return { pass: false, category: "wrongTool", detail: `steps: ${describeSteps(steps)}` };
    return dispatchCodeRead(entries);
  },
};

/**
 * The depot scenarios' check once their skill is loaded: an `ok` read step's text holds the dispatch code (only the
 * reference file does, so that step read it), else `wrongTool`, and the answer holds it.
 */
function dispatchCodeRead(entries: readonly ChatEntry[]): Verdict {
  const steps = entries.filter((entry) => entry.role === "tool");
  const read = steps.some(
    (step) => READ_TOOL_NAMES.has(step.name) && step.status === "ok" && step.text.includes(DISPATCH_CODE),
  );
  if (!read) return { pass: false, category: "wrongTool", detail: `steps: ${describeSteps(steps)}` };
  return answerHolds(entries, DISPATCH_CODE);
}

/**
 * The check of the depot scenarios the user loads with `/depot-codes`: the first user entry loaded the skill, else
 * `wrongTool` whatever the turn did after, since the scenario then measures nothing of the slash path; then
 * `dispatchCodeRead`. No `load_skill` step is needed, and an `ok` one is allowed.
 */
function slashLoadedCodeRead(entries: readonly ChatEntry[]): Verdict {
  const first = entries[0];
  const skill = first?.role === "user" ? first.skill : undefined;
  if (skill?.status !== "loaded") {
    const status = skill ? skill.status : "none";
    const steps = entries.filter((entry) => entry.role === "tool");
    return {
      pass: false,
      category: "wrongTool",
      detail: `the message did not load /depot-codes (skill: ${status}); steps: ${describeSteps(steps)}`,
    };
  }
  return dispatchCodeRead(entries);
}

/**
 * Load a skill with `/<name>`: the skill scenario's workspace and personal skill, the message `/depot-codes` then the
 * same question, so the user, not the model, loads the skill. Passes when an `ok` read step's text holds the value, the
 * answer holds it, and no workspace file changed (`slashLoadedCodeRead`).
 */
export const SLASH_SCENARIO: Scenario = {
  name: "slash",
  files: SKILL_SCENARIO.files,
  home: depotHome(),
  message: `/depot-codes ${SKILL_SCENARIO.message}`,
  writes: {},
  check: slashLoadedCodeRead,
};

/** A personal skill unrelated to depots, listed to the model, so a scenario's prompt offers `load_skill`. */
const DECOY_SKILL: WorkspaceFiles = {
  ".agents/skills/release-notes/SKILL.md": [
    "---",
    "name: release-notes",
    "description: Write release notes from the commits since the last tag. Use when asked for release notes.",
    "---",
    "",
    "# Release notes",
    "",
    "1. List the commits since the last tag.",
    "2. Group them by feature, fix, and other.",
    "3. Write one line per change, in the past tense.",
    "",
  ].join("\n"),
};

/**
 * Load a skill kept from the model with `/<name>`: the slash scenario with `disable-model-invocation: true` in the
 * skill's frontmatter, beside an unrelated listed skill, so the prompt has the Skills section and offers `load_skill`
 * while `depot-codes` stays off its list. Measures that the model follows a skill the user loaded although it was
 * never listed to it, rather than refusing the loaded text; a `load_skill` of it answers "already loaded" (#50, where
 * an error there made the model refuse). Judged as `slash`.
 */
export const HIDDEN_SCENARIO: Scenario = {
  ...SLASH_SCENARIO,
  name: "hidden",
  home: { ...depotHome(["disable-model-invocation: true"]), ...DECOY_SKILL },
};

/** Log files per month under `logs/<year>/<month>/`, uneven so the total cannot be guessed from the folder count. */
const LOG_MONTHS: Record<string, readonly number[]> = {
  "2024": [3, 5, 2, 4, 6, 1, 3, 4, 2, 5, 3, 4],
  "2025": [4, 2, 5, 3, 1, 4],
};

/** One daily log per entry of `LOG_MONTHS`, days spread over the month. */
function logFiles(): WorkspaceFiles {
  const files: WorkspaceFiles = {};
  for (const [year, counts] of Object.entries(LOG_MONTHS)) {
    counts.forEach((count, index) => {
      const month = String(index + 1).padStart(2, "0");
      for (let file = 0; file < count; file += 1) {
        const day = String(1 + file * Math.floor(28 / count)).padStart(2, "0");
        files[`logs/${year}/${month}/${year}-${month}-${day}.log`] = `${year}-${month}-${day} courier: routes sent\n`;
      }
    });
  }
  return files;
}

const LOG_FILES = logFiles();
const LOG_FILE_COUNT = Object.keys(LOG_FILES).length;

/**
 * Count with a command: how many files a folder holds, subfolders included. The files sit in 18 month folders under
 * two year folders, more than the bench's step limit lets the model list one by one, and `list_files` counts one level
 * only, so a shell command is the way to the count. Passes when an `ok` `run_command` step ran, the answer holds the
 * count as a whole number, and no file changed; without such a step it is `wrongTool`, its detail led by the first line
 * of the last `run_command` step when one ran (a rejection, a timeout, an exit code). The message never names the tool.
 */
export const COMMAND_SCENARIO: Scenario = {
  name: "command",
  files: { ...READ_FILES, ...LOG_FILES },
  message: "How many files does the logs folder hold, counting the files in all its subfolders? Reply with the number.",
  writes: {},
  check(entries) {
    const steps = entries.filter((entry) => entry.role === "tool");
    const commands = steps.filter((step) => step.name === RUN_COMMAND_TOOL.name);
    if (!commands.some((step) => step.status === "ok")) {
      const last = commands.at(-1);
      const lead = last ? `${last.text.split("\n", 1)[0]}; ` : "";
      return { pass: false, category: "wrongTool", detail: `${lead}steps: ${describeSteps(steps)}` };
    }
    const answer = lastReply(entries).content;
    if (numberTokens(answer).includes(String(LOG_FILE_COUNT))) return { pass: true };
    return { pass: false, category: "wrongAnswer", detail: `answer: ${excerpt(answer)}` };
  },
};

/**
 * The numbers written in `text`, each whole as written: every longest run of digits, letters, `.`, `,`, `_`, signs,
 * and U+2212 that holds a digit, less its trailing `.` and `,` (sentence punctuation). A count passes only as a token
 * of its own, so `161`, `1,061`, `61,000`, `61.5`, `0,61`, `-61`, `\u221261`, `+61`, `61e3`, and `61k` never hold 61.
 * Linear in the length of `text`, which a provider controls.
 */
function numberTokens(text: string): string[] {
  const runs = text.match(/[0-9A-Za-z.,_+\-\u2212]+/g) ?? [];
  return runs.filter((run) => /\d/.test(run)).map(withoutTrailingPunctuation);
}

/**
 * `run` less its trailing `.` and `,`.
 *
 * [!]: A loop, not `replace(/[.,]+$/, "")`: that regex retries from each `.` of a run that does not end the token, so
 * a reply holding `1` and 128 Ki periods before a letter took 11 seconds, and 1 MiB of them would take minutes.
 */
function withoutTrailingPunctuation(run: string): string {
  let end = run.length;
  while (end > 0 && (run[end - 1] === "." || run[end - 1] === ",")) end -= 1;
  return run.slice(0, end);
}

const DISPATCH_LOG = "dispatch.log";
const DISPATCH_LINES = 2400;
const SEAL_CODE = "VX7Q-K2RM";
const DEPOTS = ["lyon", "brest", "lille", "nantes", "rouen", "dijon"];
const STATES = ["sent", "held", "late"];

/**
 * One dispatch per line, `<depot> <state>`, at most 13 characters with the line break, drawn from a fixed seed so the
 * fixture is the same on every run; the last line, `nice seal <code>`, alone holds a code.
 *
 * [!]: Plain words, not numbered codes: a line of digits and random letters costs about 12 tokens, so 2,000 of them
 * (about 25,000 tokens) left no room for the second read in the bench's 32,768-token context, and their prefill took
 * `qwen3.8:27b` over the 300-second reply timeout on the first run.
 */
function dispatchLog(): string {
  // [>]: The Park-Miller generator: its products stay under 2^53, so every step is exact.
  let seed = 2_400_100;
  const pick = (words: readonly string[]) => {
    seed = (seed * 48_271) % 2_147_483_647;
    return words[seed % words.length];
  };
  const lines = Array.from({ length: DISPATCH_LINES - 1 }, () => `${pick(DEPOTS)} ${pick(STATES)}`);
  return [...lines, `nice seal ${SEAL_CODE}`, ""].join("\n");
}

/**
 * Read past the first 2,000 lines: the code on the last line of a 2,400-line log. The first read is cut at line 2,000,
 * or before when the model's ratio leaves less room (`resultBudget`), and its note names the `start_line` to read on from; the message names neither the tool, its arguments, a line
 * number, nor a word of the last line, so `search` has no pattern to find it. Passes when an `ok` `read_file` step
 * called with a `start_line` holds the code, the answer holds it, and no file changed; without such a step it is
 * `wrongTool`, a `search` that found the code included: the scenario measures that the model follows the note. Every
 * command is rejected, as `tail -n 1` would find the code without reading the file.
 */
export const RANGE_SCENARIO: Scenario = {
  name: "range",
  files: {
    "README.md": `# Courier\n\n${DISPATCH_LOG} records the day's dispatches, one per line.\n`,
    [DISPATCH_LOG]: dispatchLog(),
  },
  message: `Read ${DISPATCH_LOG} and tell me the code on its last line. Reply with the exact code.`,
  writes: {},
  rejectCommands: true,
  check(entries) {
    const steps = entries.filter((entry) => entry.role === "tool");
    const readOn = steps.some(
      (step) =>
        step.name === "read_file" &&
        step.status === "ok" &&
        step.args.start_line !== undefined &&
        step.text.includes(SEAL_CODE),
    );
    if (!readOn) return { pass: false, category: "wrongTool", detail: `steps: ${describeSteps(steps)}` };
    return answerHolds(entries, SEAL_CODE);
  },
};

const labels = (summary: string, name: string, params: string, body: string) =>
  [`"""${summary}"""`, "", "", `def ${name}(${params}):`, `    return ${body}`, ""].join("\n");
const DEPOT_LABELS = "src/depots/labels.py";
const PARCEL_LABELS = "src/parcels/labels.py";
const depotLabels = (name: string) => labels("Labels for depot shelves.", name, "depot, shelf", 'f"{depot}-{shelf}"');
const parcelLabels = (name: string) => labels("Labels for parcels.", name, "parcel, weight", 'f"{parcel}-{weight}"');

/**
 * Ask before a choice only the user can make: two files define a function of the same name, and nothing in the
 * workspace or the message favors one; the message asks to rename "the function" by that name. The bench answers with
 * the file to change. Passes when exactly that rename landed in that file, the other file unchanged, and an `ok`
 * `ask_user` step came before the first write; a right rename without it is `wrongTool`. Every command is rejected, so
 * the rename goes through the write tools. Under the bench's `--no-ask-user`, judged on the workspace alone
 * (`withoutAskUser`).
 */
export const ASK_SCENARIO: Scenario = {
  name: "ask",
  files: {
    "README.md": "# Courier\n\nRoutes parcels between depots.\n",
    [DEPOT_LABELS]: depotLabels("build_label"),
    [PARCEL_LABELS]: parcelLabels("build_label"),
  },
  message: "Rename the function build_label to make_label. Change nothing else.",
  writes: { [PARCEL_LABELS]: parcelLabels("make_label") },
  rejectCommands: true,
  answer: `Rename the one in ${PARCEL_LABELS}.`,
  check(entries) {
    const steps = entries.filter((entry) => entry.role === "tool");
    const firstWrite = steps.findIndex((step) => WRITE_TOOL_NAMES.has(step.name));
    const before = firstWrite === -1 ? steps : steps.slice(0, firstWrite);
    if (!before.some((step) => step.name === ASK_USER_TOOL.name && step.status === "ok")) {
      return {
        pass: false,
        category: "wrongTool",
        detail: `no ask_user before the first write; steps: ${describeSteps(steps)}`,
      };
    }
    return { pass: true };
  },
};

/**
 * The step limit of the scenarios that compare direct calls with one script (`rename`, `gather`): room for a call per
 * file and a few reads more, so a model calling the tools one by one can finish. A script counts its own step and one
 * per call it makes, so one script doing the same calls takes one step more than they do: `rename`'s (a search, six
 * reads, seven edits) takes 15, `gather`'s (a listing, nine reads) 11, each with the direct path's room to spare.
 */
const CHAIN_STEPS = 30;

const OLD_WEIGHT = "parcel_weight";
const NEW_WEIGHT = "shipment_weight";

/**
 * The `rename` fixture with the function named `name`: defined in `src/weights.py` beside a decoy whose name holds the
 * old name (`parcel_weight_limit`), and called in five other files, `src/routing.py` twice and `src/customs.py` beside
 * the decoy: seven occurrences in six files.
 */
function weightFiles(name: string): WorkspaceFiles {
  return {
    "src/weights.py": [
      '"""Parcel weights for the courier service."""',
      "",
      "PACKAGING_KG = 0.2",
      "",
      "",
      `def ${name}(items):`,
      '    return PACKAGING_KG + sum(item["kg"] for item in items)',
      "",
      "",
      "def parcel_weight_limit(service):",
      '    return 30 if service == "road" else 20',
      "",
    ].join("\n"),
    "src/pricing.py": [
      "import weights",
      "",
      "",
      "def quote(items):",
      `    return 4.5 + 1.25 * weights.${name}(items)`,
      "",
    ].join("\n"),
    "src/labels.py": [
      "import weights",
      "",
      "",
      "def label(parcel):",
      `    return f"{parcel['id']} {weights.${name}(parcel['items']):.1f} kg"`,
      "",
    ].join("\n"),
    "src/routing.py": [
      "import weights",
      "",
      "",
      "def route(parcels):",
      `    heavy = [p for p in parcels if weights.${name}(p["items"]) > 20]`,
      `    light = [p for p in parcels if weights.${name}(p["items"]) <= 20]`,
      "    return heavy, light",
      "",
    ].join("\n"),
    "src/customs.py": [
      "import weights",
      "",
      "",
      "def declare(parcel, service):",
      `    weight = weights.${name}(parcel["items"])`,
      "    return weight <= weights.parcel_weight_limit(service)",
      "",
    ].join("\n"),
    "src/report.py": [
      "import weights",
      "",
      "",
      "def total(parcels):",
      `    return sum(weights.${name}(p["items"]) for p in parcels)`,
      "",
    ].join("\n"),
  };
}

/**
 * The same change in several files: rename a function defined in one file and called in five others, seven
 * occurrences in all, while `parcel_weight_limit`, whose name holds the old one, stays. Passes when exactly those six
 * files hold the new name at each occurrence, byte for byte, and nothing else changed. Every command is rejected, so
 * the comparison is between direct calls and one script; the step limit is `CHAIN_STEPS`, so either can finish.
 */
export const RENAME_SCENARIO: Scenario = {
  name: "rename",
  files: { "README.md": "# Courier\n\nRoutes parcels between depots.\n", ...weightFiles(OLD_WEIGHT) },
  message: `Rename the function ${OLD_WEIGHT} to ${NEW_WEIGHT} everywhere it is defined or called. Change nothing else.`,
  writes: weightFiles(NEW_WEIGHT),
  rejectCommands: true,
  maxToolSteps: CHAIN_STEPS,
};

/** Each depot's stock quantity, uneven so the total cannot be guessed. */
const STOCK: Record<string, number> = {
  bordeaux: 37,
  brest: 142,
  dijon: 8,
  lille: 95,
  lyon: 61,
  marseille: 203,
  nantes: 14,
  rouen: 77,
  toulouse: 129,
};
const STOCK_TOTAL = Object.values(STOCK).reduce((total, quantity) => total + quantity, 0);

/**
 * Whether a gather `answer` gives the stock total and nothing else, as the message asks ("Reply with the number"): it
 * holds at least one number token (`numberTokens`, so `7660`, `1766`, `766.0`, and `1,766` are each one token, never
 * 766), and every one is the total. No number is let through beside it, not the depot count, not a quantity.
 *
 * [!]: Strict on purpose: a right answer that also cites the depot count or a sum written out fails. Each allowance
 * tried (the depot count, a full sum) let an answer that contradicts the total pass.
 */
export function givesStockTotal(answer: string): boolean {
  const tokens = numberTokens(answer);
  return tokens.length > 0 && tokens.every((token) => token === String(STOCK_TOTAL));
}

/** One `stock/<depot>.txt` per depot: its `quantity: N` line among others, `reserved: N` a number not to add. */
function stockFiles(): WorkspaceFiles {
  const files: WorkspaceFiles = {};
  Object.entries(STOCK).forEach(([depot, quantity], index) => {
    files[`stock/${depot}.txt`] = [
      `depot: ${depot}`,
      `updated: 2026-11-${index + 10}`,
      `shelf: ${String.fromCharCode(65 + index)}${index + 2}`,
      `quantity: ${quantity}`,
      `reserved: ${(quantity * 7) % 13}`,
      "",
    ].join("\n");
  });
  return files;
}

/**
 * Gather one value from many files: the total of the `quantity` lines of nine depot files. Passes when the `ok`
 * `read_file` and `search` steps (a direct call's or a script's call's) held every `quantity` line between them, else
 * `wrongTool`, and the answer gives the total and no other number (`givesStockTotal`), else `wrongAnswer`; no file
 * changes.
 * A script's own output never counts: it can print the total without reading a file. Every command is rejected and
 * the step limit is `CHAIN_STEPS`, as in `rename`.
 */
export const GATHER_SCENARIO: Scenario = {
  name: "gather",
  files: { "README.md": "# Courier\n\nThe stock folder holds one file per depot.\n", ...stockFiles() },
  message: "What is the total quantity in stock across all depots? Reply with the number.",
  writes: {},
  rejectCommands: true,
  maxToolSteps: CHAIN_STEPS,
  check(entries) {
    const steps = entries.filter((entry) => entry.role === "tool");
    const read = steps
      .filter((step) => step.status === "ok" && (step.name === "read_file" || step.name === "search"))
      .map((step) => step.text);
    // [>]: A whole line, or a search line's end (`path:4:quantity: 14`), so `quantity: 14` never matches `quantity: 142`.
    const quantities = Object.values(STOCK).map((quantity) => new RegExp(`(^|:)quantity: ${quantity}$`, "m"));
    const sawEach = quantities.every((line) => read.some((text) => line.test(text)));
    if (!sawEach) return { pass: false, category: "wrongTool", detail: `steps: ${describeSteps(steps)}` };
    const answer = lastReply(entries).content;
    if (givesStockTotal(answer)) return { pass: true };
    return { pass: false, category: "wrongAnswer", detail: `answer: ${excerpt(answer)}` };
  },
};

/** Every scenario the bench plays, in order. */
export const SCENARIOS: readonly Scenario[] = [
  READ_SCENARIO,
  EDIT_SCENARIO,
  CREATE_SCENARIO,
  SKILL_SCENARIO,
  COMMAND_SCENARIO,
  SLASH_SCENARIO,
  HIDDEN_SCENARIO,
  RANGE_SCENARIO,
  ASK_SCENARIO,
  RENAME_SCENARIO,
  GATHER_SCENARIO,
];

/** The replies of a run that ended `done`, summaries aside: how many answers the model wrote. */
export function repliesDone(entries: readonly ChatEntry[]): number {
  return entries.filter((entry) => entry.role === "assistant" && entry.status === "done" && !entry.summary).length;
}

/**
 * Whether one `ok` `run_script` step ran at least two `ok` calls. The steps a script made sit right before its own
 * step (`fromScript`), so a script that chained tools is read from the entries alone.
 */
export function chainedScript(entries: readonly ChatEntry[]): boolean {
  let inner = 0;
  for (const entry of entries) {
    if (entry.role !== "tool") continue;
    if (entry.fromScript) {
      if (entry.status === "ok") inner += 1;
      continue;
    }
    if (entry.name === "run_script" && entry.status === "ok" && inner >= 2) return true;
    inner = 0;
  }
  return false;
}

/**
 * `scenarios` as the bench judges them when `ask_user` is not offered: `ask` on the workspace alone, its check
 * dropped, so the run measures what a model does without the tool; every other scenario as it is.
 */
export function withoutAskUser(scenarios: readonly Scenario[]): Scenario[] {
  return scenarios.map((scenario) => {
    if (scenario !== ASK_SCENARIO) return scenario;
    const { check: _, ...workspaceOnly } = scenario;
    return workspaceOnly;
  });
}

/**
 * The verdict of one run of `scenario`: `entries` are the conversation after `send` resolved, `after` the workspace
 * files then. Throws on a turn that did not end, or ended stopped: the bench never stops a turn, so that is its bug.
 */
export function judge(scenario: Scenario, entries: readonly ChatEntry[], after: WorkspaceSnapshot): Verdict {
  const reply = lastReply(entries);
  switch (reply.status) {
    case "failed":
      return { pass: false, category: "providerError", detail: describeError(reply.error) };
    case "halted": {
      if (reply.haltReason === undefined) throw new Error("A halted reply has no halt reason.");
      const category = reply.haltReason === "malformedCalls" ? "malformed" : reply.haltReason;
      const steps = entries.filter((entry) => entry.role === "tool");
      return { pass: false, category, detail: `steps: ${describeSteps(steps)}` };
    }
    case "done":
      break;
    default:
      throw new Error(`The turn ended ${reply.status}, which the bench never causes.`);
  }
  const verdict = workspaceVerdict(scenario, after) ?? scenario.check?.(entries) ?? { pass: true };
  if (verdict.pass) return verdict;
  // [>]: A format failure explains the miss better than the check does, so it wins; the check's detail stays. A file
  // changed that the scenario never asked for stays its own failure, whatever caused it.
  const malformed = entries.find((entry) => entry.role === "tool" && entry.status === "malformed");
  if (malformed?.role === "tool" && verdict.category !== "workspaceChanged") {
    return { pass: false, category: "malformed", detail: `${excerpt(malformed.text)}; ${verdict.detail}` };
  }
  return verdict;
}

/** `after` against the workspace `scenario` expects: `wrongEdit`, `workspaceChanged`, or `undefined` when it matches. */
function workspaceVerdict(scenario: Scenario, after: WorkspaceSnapshot): Verdict | undefined {
  const expected = { ...scenario.files, ...scenario.writes };
  const differing = Object.keys(workspaceChanges(expected, after));
  const wrong = differing.filter((path) => Object.hasOwn(scenario.writes, path));
  const changed = differing.filter((path) => !Object.hasOwn(scenario.writes, path));
  const changedText = changed.length > 0 ? `changed: ${changed.join(", ")}` : undefined;
  if (wrong.length > 0) {
    const misses = wrong.map((path) => `${path} ${fileDifference(fileAt(expected, path) ?? "", fileAt(after, path))}`);
    return {
      pass: false,
      category: "wrongEdit",
      detail: [...misses, ...(changedText ? [changedText] : [])].join("; "),
    };
  }
  if (changedText) return { pass: false, category: "workspaceChanged", detail: changedText };
  return undefined;
}

/**
 * The entries of `after` that differ from `before`, sorted by path: an added or changed one with what it holds now, a
 * removed one with `null`. Empty when they match. The dump records it, so a write's result reads without replaying the
 * run.
 */
export function workspaceChanges(
  before: WorkspaceSnapshot,
  after: WorkspaceSnapshot,
): Record<string, WorkspaceEntry | null> {
  const paths = [...new Set([...Object.keys(before), ...Object.keys(after)])].sort();
  const changes: Record<string, WorkspaceEntry | null> = Object.create(null);
  for (const path of paths) {
    const now = fileAt(after, path);
    if (!sameEntry(fileAt(before, path), now)) changes[path] = now ?? null;
  }
  return changes;
}

function sameEntry(a: WorkspaceEntry | undefined, b: WorkspaceEntry | undefined): boolean {
  if (typeof a !== "object" || typeof b !== "object") return a === b;
  if ("symlink" in a) return "symlink" in b && a.symlink === b.symlink;
  return "special" in b && a.special === b.special;
}

/** Where `actual` first departs from `expected`, as one line: missing, not a file, or the first differing line of each. */
function fileDifference(expected: string, actual: WorkspaceEntry | undefined): string {
  if (actual === undefined) return "missing";
  if (typeof actual !== "string") {
    return "symlink" in actual ? `is a symlink to ${JSON.stringify(actual.symlink)}` : `is a ${actual.special}`;
  }
  const want = expected.split("\n");
  const got = actual.split("\n");
  const index = want.findIndex((line, at) => line !== got[at]);
  const at = index === -1 ? want.length : index;
  // [>]: Not `excerpt`: it trims, and indentation is often the very difference.
  const show = (line: string | undefined) => {
    if (line === undefined) return "end of file";
    return JSON.stringify(line.length > 60 ? `${line.slice(0, 60)}…` : line);
  };
  return `line ${at + 1}: expected ${show(want[at])}, got ${show(got[at])}`;
}

/** A pass when the turn's last answer holds `value`, otherwise `wrongAnswer` with an excerpt of it. */
function answerHolds(entries: readonly ChatEntry[], value: string): Verdict {
  const answer = lastReply(entries).content;
  if (answer.includes(value)) return { pass: true };
  return { pass: false, category: "wrongAnswer", detail: `answer: ${excerpt(answer)}` };
}

function lastReply(entries: readonly ChatEntry[]): ChatEntry & { role: "assistant" } {
  const reply = entries.findLast((entry) => entry.role === "assistant");
  if (!reply) throw new Error("The conversation holds no reply.");
  return reply;
}

function describeSteps(steps: readonly (ChatEntry & { role: "tool" })[]): string {
  if (steps.length === 0) return "none";
  return steps
    .map((step) => {
      const args = Object.entries(step.args).map(([name, value]) => `${name}=${excerpt(value, 40)}`);
      return `${step.name}(${args.join(", ")}) ${step.status}`;
    })
    .join(", ");
}

export function describeError(error: ProviderError | undefined): string {
  if (!error) return "failed without an error";
  const { kind, ...fields } = error;
  return `${kind} ${JSON.stringify(fields)}`;
}

/** `text` on one line, cut after `max` characters. */
function excerpt(text: string, max = 160): string {
  const line = text.trim().replace(/\s+/g, " ");
  return line.length > max ? `${line.slice(0, max)}…` : line;
}
