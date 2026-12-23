import { afterAll, afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { SettingMode } from "./approval";
import { ChatController, type ChoiceStore } from "./chatController";
import { checkCommand, endingCheck, saveCheckCommand } from "./checkCommand";
import { type ConversationRecord, parseConversation, serializeConversation } from "./conversation";
import { memoryFiles } from "./conversationFixture";
import { ConversationStore } from "./conversationStore";
import { hasFinalAnswer, lastTurnActions, unrevertedEffects } from "./lastTurn";
import { parseLimits } from "./limits";
import type { TurnEvent } from "./notifications";
import type { ChatEntry, ChatState } from "./protocol";
import { ProviderSupport } from "./providerSupport";
import { recordingApplier } from "./recordedChanges";
import { composeSystemPrompt } from "./systemPrompt";
import { workspaceToolRunner } from "./toolRunner";
import { approvalApplier, fileApplier } from "./writeTools";

type NativeCall = { id: string; name: string; arguments: string };
type Scripted = string | { content: string; toolCall: NativeCall };
type Message = { role: string; content: string };

/** Replies still to send, one per chat request, and the requests received; reset before each test. */
let script: Scripted[] = [];
let requests: { messages: Message[]; tools?: { function: { name: string } }[] }[] = [];

const server = Bun.serve({
  port: 0,
  async fetch(request) {
    if (request.url.endsWith("/models")) return Response.json({ data: [{ id: "m" }] });
    requests.push((await request.json()) as (typeof requests)[number]);
    const reply = script.shift();
    if (reply === undefined) return new Response("script exhausted", { status: 500 });
    const { content, toolCall } = typeof reply === "string" ? { content: reply, toolCall: undefined } : reply;
    const calls = toolCall && [
      {
        index: 0,
        id: toolCall.id,
        type: "function",
        function: { name: toolCall.name, arguments: toolCall.arguments },
      },
    ];
    const delta = { content, ...(calls ? { tool_calls: calls } : {}) };
    return new Response(`data: ${JSON.stringify({ choices: [{ delta }] })}\n\ndata: [DONE]\n\n`, {
      headers: { "content-type": "text/event-stream" },
    });
  },
});
afterAll(() => server.stop(true));

let dir = "";
beforeEach(() => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), "broke-code-check-")));
  requests = [];
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

function memoryStore(): ChoiceStore {
  const values = new Map<string, unknown>();
  return {
    get: <T>(key: string) => values.get(key) as T | undefined,
    update: async (key, value) => void values.set(key, value),
  };
}

async function until(holds: () => boolean): Promise<void> {
  for (let waited = 0; !holds(); waited += 5) {
    if (waited > 5000) throw new Error("timed out");
    await Bun.sleep(5);
  }
}

const write = (path: string, content: string) =>
  `<write_file>\n<path>${path}</path>\n<content>\n${content}\n</content>\n</write_file>`;
const read = (path: string) => `<read_file>\n<path>${path}</path>\n</read_file>`;

type Options = {
  mode?: SettingMode;
  plan?: boolean;
  native?: boolean;
  steps?: number;
  denied?: string[];
  timeoutMs?: number;
  shell?: string;
  codeMode?: boolean;
  roots?: { name: string; path: string }[];
};

/**
 * Controller over the temporary workspace, wired as the extension wires it, whose provider answers with `replies` and
 * whose check command is `command` (`undefined`: never set).
 */
async function checked(command: string | undefined, replies: Scripted[], options: Options = {}) {
  script = [...replies];
  const roots = options.roots ?? [{ name: "ws", path: dir }];
  const host = {
    preview: async () => ({ show: async () => {}, close: async () => {} }),
    hasUnsavedChanges: async () => false,
  };
  const workspaceState = memoryStore();
  if (command !== undefined) await saveCheckCommand(workspaceState, command);
  const states: ChatState[] = [];
  const events: TurnEvent[] = [];
  const files = memoryFiles();
  const runtime = realpathSync(process.execPath);
  const controller = new ChatController({
    apiKeys: { get: async () => undefined },
    workspaceState,
    publish: (state) => states.push(JSON.parse(JSON.stringify(state)) as ChatState),
    mentions: {
      read: async (path) => {
        throw new Error(`unexpected mention ${path}`);
      },
    },
    store: new ConversationStore(files),
    providerSupport: new ProviderSupport(),
    tools: workspaceToolRunner(
      () => roots,
      { ripgrepCandidates: [] },
      (current, { requestApproval, changes }) =>
        approvalApplier(recordingApplier(fileApplier(current), changes), host, requestApproval),
      () => ({ shell: options.shell ?? "/bin/sh", timeoutMs: options.timeoutMs ?? 10_000 }),
    ),
    instructions: { read: async () => [] },
    skills: { read: async () => ({ skills: [], warnings: [] }) },
    limits: { read: () => parseLimits({ maxToolSteps: options.steps, contextSizes: undefined }) },
    settingMode: () => options.mode ?? "autoEdit",
    undo: { roots: () => roots, hasUnsavedChanges: async () => false },
    turnEvents: (event) => events.push(event),
    ...(options.denied ? { deniedCommands: () => options.denied! } : {}),
    ...(options.codeMode
      ? { codeMode: { scriptEnv: async () => ({ runtime: [runtime], environment: {}, readable: [] }) } }
      : {}),
  });
  const state = () => controller.snapshot;
  controller.setProviders({
    providers: [
      {
        name: "Agent",
        baseUrl: `http://localhost:${server.port}/v1`,
        ...(options.native ? { nativeToolCalls: true as const } : {}),
      },
    ],
    skipped: [],
  });
  await until(() => state().model === "m");
  if (options.plan) await controller.setMode("plan");
  const saved = () => JSON.parse(files.files.get(`${state().conversationId}.json`)!) as ConversationRecord;
  return { controller, state, states, events, saved };
}

const checks = (entries: readonly ChatEntry[]) =>
  entries.flatMap((entry) => (entry.role === "tool" && entry.name === "check_command" ? [entry] : []));
const shape = (entries: readonly ChatEntry[]) =>
  entries.map((entry) => (entry.role === "tool" ? `${entry.name}:${entry.status}` : entry.role));
/** Counts its runs in `runs.txt`, then passes only once `a.txt` holds "good". */
const GOOD = "echo run >> runs.txt; grep -q good a.txt";
const runs = () =>
  existsSync(join(dir, "runs.txt")) ? readFileSync(join(dir, "runs.txt"), "utf8").split("\n").length - 1 : 0;

describe("the stored check command", () => {
  test("is trimmed, cleared by a blank text, and ignored when the stored value is no text", async () => {
    const store = memoryStore();
    expect(checkCommand(store)).toBeUndefined();
    await saveCheckCommand(store, "  bun test ");
    expect(checkCommand(store)).toBe("bun test");
    await saveCheckCommand(store, "   ");
    expect(checkCommand(store)).toBeUndefined();
    for (const value of [42, true, null, ["rm"], { command: "rm" }, " "]) {
      await store.update("brokeCode.checkCommand", value);
      expect(checkCommand(store)).toBeUndefined();
    }
  });

  test("a save that fails rejects, so the caller can show it", async () => {
    const store: ChoiceStore = { get: () => undefined, update: () => Promise.reject(new Error("disk full")) };
    await expect(Promise.resolve(saveCheckCommand(store, "bun test"))).rejects.toThrow("disk full");
  });
});

describe("the check command at the end of a turn", () => {
  test("runs without a click in Ask, and its pass is a step after the final answer", async () => {
    const { controller, state, states, events } = await checked(
      "pwd; grep good a.txt",
      [write("a.txt", "good"), "Done."],
      {
        mode: "ask",
      },
    );
    const turn = controller.send("fix it");
    await until(() => state().approval !== undefined);
    controller.approve(state().approval!.id);
    await turn;

    const { entries } = state();
    expect(shape(entries)).toEqual(["user", "assistant", "write_file:ok", "assistant", "check_command:ok"]);
    expect(entries[3]).toMatchObject({ content: "Done.", status: "done" });
    expect(entries[4]).toEqual({
      role: "tool",
      name: "check_command",
      args: { command: "pwd; grep good a.txt" },
      status: "ok",
      text: `exit code 0\nstdout:\n${dir}\ngood\nstderr: (empty)`,
      approval: "auto",
    });
    expect(requests).toHaveLength(2);
    // [>]: Only the write asked: the check never opened a request.
    expect(states.every((s) => s.approval === undefined || s.approval.kind === "write")).toBe(true);
    expect(events.at(-1)).toEqual({ kind: "turnEnded", status: "done", summary: false, empty: false });
    expect(endingCheck(entries, 3)?.status).toBe("ok");
  });

  test("runs in the first workspace folder, even when the turn wrote in the second", async () => {
    const roots = ["first", "second"].map((name) => ({ name, path: join(dir, name) }));
    for (const root of roots) mkdirSync(root.path);
    const { controller, state } = await checked("pwd", [write("second/a.txt", "x"), "Done."], { roots });
    await controller.send("go");
    expect(existsSync(join(dir, "second", "a.txt"))).toBe(true);
    expect(checks(state().entries).map((step) => step.text)).toEqual([
      `exit code 0\nstdout:\n${join(dir, "first")}\nstderr: (empty)`,
    ]);
  });

  test("while it runs the turn is in flight and the state names the command", async () => {
    const { controller, state, states } = await checked("sleep 0.1", [write("a.txt", "x"), "Done."]);
    await controller.send("go");
    const running = states.filter((s) => s.checkRunning !== undefined);
    expect(running.length).toBeGreaterThan(0);
    for (const s of running) {
      expect(s.checkRunning).toBe("sleep 0.1");
      expect(s.entries.at(-1)).toMatchObject({ role: "assistant", content: "Done.", status: "streaming" });
    }
    expect(state().checkRunning).toBeUndefined();
  });

  test("the answer stays the last one for Retry, the final answer, Undo changes, and the queue", async () => {
    const { controller, state } = await checked("true", [write("a.txt", "x"), "Done.", "Next answer."]);
    const turn = controller.send("go");
    await controller.queueMessage("and then", []);
    await until(() => state().checkRunning !== undefined || checks(state().entries).length > 0);
    await turn;
    const first = state().entries.slice(0, 5);
    expect(shape(first)).toEqual(["user", "assistant", "write_file:ok", "assistant", "check_command:ok"]);
    expect(hasFinalAnswer(first)).toBe(true);
    expect(lastTurnActions(first)).toEqual({ user: 0, reply: 3, continues: false });
    expect(state().undo).toMatchObject({ reply: 3, ranCommand: true });
    expect(state().queue).toEqual([]);
    expect(state().entries.at(-1)).toMatchObject({ content: "Next answer.", status: "done" });
    // [>]: The next request joins the check's result and the next message, so the roles alternate.
    expect(requests[2]!.messages.map((message) => message.role)).toEqual([
      "system",
      "user",
      "assistant",
      "user",
      "assistant",
      "user",
    ]);
    expect(requests[2]!.messages.at(-1)!.content).toBe(
      '<tool_result tool="check_command" status="ok">\nexit code 0\nstdout: (empty)\nstderr: (empty)\n</tool_result>\n\nand then',
    );
  });

  test("Retry removes the check step with its turn", async () => {
    const { controller, state } = await checked("true", [write("a.txt", "x"), "Done.", "Again."]);
    await controller.send("go");
    await controller.retry({ conversationId: state().conversationId, entries: state().entries.length });
    expect(shape(state().entries)).toEqual(["user", "assistant"]);
  });

  test("does not run when it is off, when the turn wrote nothing, or when the write was rejected", async () => {
    const off = await checked(undefined, [write("a.txt", "x"), "Done."]);
    await off.controller.send("go");
    expect(shape(off.state().entries)).toEqual(["user", "assistant", "write_file:ok", "assistant"]);

    const reading = await checked(GOOD, [read("a.txt"), "Read."]);
    await reading.controller.send("go");
    expect(checks(reading.state().entries)).toEqual([]);

    const rejected = await checked(GOOD, [write("a.txt", "bad"), "Done."], { mode: "ask" });
    const turn = rejected.controller.send("go");
    await until(() => rejected.state().approval !== undefined);
    rejected.controller.reject(rejected.state().approval!.id);
    await turn;
    expect(checks(rejected.state().entries)).toEqual([]);
    expect(runs()).toBe(0);
  });

  test("does not run in Plan, nor after a failed reply or Stop", async () => {
    const plan = await checked(GOOD, [write("a.txt", "x"), "The plan."], { plan: true });
    await plan.controller.send("go");
    expect(plan.state().entries.at(-1)).toMatchObject({ content: "The plan.", status: "done" });

    const failed = await checked(GOOD, [write("a.txt", "x")]);
    await failed.controller.send("go");
    expect(failed.state().entries.at(-1)).toMatchObject({ status: "failed" });

    const stopped = await checked(GOOD, [write("a.txt", "x"), "Done."], { mode: "ask" });
    const turn = stopped.controller.send("go");
    await until(() => stopped.state().approval !== undefined);
    stopped.controller.stop();
    await turn;
    expect(stopped.state().entries.at(-1)).toMatchObject({ status: "stopped" });
    expect(runs()).toBe(0);
  });

  test("runs after a write a script made", async () => {
    const code = 'await write_file({ path: "a.txt", content: "good" });';
    const { controller, state } = await checked(
      GOOD,
      [`<run_script>\n<code>\n${code}\n</code>\n</run_script>`, "Done."],
      {
        codeMode: true,
      },
    );
    await controller.send("go");
    expect(shape(state().entries)).toEqual([
      "user",
      "assistant",
      "write_file:ok",
      "run_script:ok",
      "assistant",
      "check_command:ok",
    ]);
  });

  test("runs in the sandbox: a write outside the workspace is refused", async () => {
    const outside = join(process.env.HOME!, `.broke-code-check-${process.pid}`);
    const { controller, state } = await checked(`touch '${outside}'`, [write("a.txt", "x"), "Done.", "Blocked."]);
    await controller.send("go");
    expect(existsSync(outside)).toBe(false);
    expect(checks(state().entries)[0]!.text).toContain("Operation not permitted");
  });

  test("a failure goes back to the model, which fixes it, and the check runs again and passes", async () => {
    const { controller, state, events } = await checked(GOOD, [
      write("a.txt", "bad"),
      "Done.",
      write("a.txt", "good"),
      "Fixed.",
    ]);
    await controller.send("go");
    const { entries } = state();
    expect(shape(entries)).toEqual([
      "user",
      "assistant",
      "write_file:ok",
      "assistant",
      "check_command:error",
      "assistant",
      "write_file:ok",
      "assistant",
      "check_command:ok",
    ]);
    const { messages } = requests[2]!;
    expect(messages.map((message) => message.role)).toEqual([
      "system",
      "user",
      "assistant",
      "user",
      "assistant",
      "user",
    ]);
    expect(messages.at(-2)!.content).toBe("Done.");
    expect(messages.at(-1)!.content).toStartWith('<tool_result tool="check_command" status="error">\nexit code 1\n');
    expect(messages.at(-1)!.content).toContain("Fix the cause, or explain what blocks it.");
    expect(runs()).toBe(2);
    expect(endingCheck(entries, 7)?.status).toBe("ok");
    expect(endingCheck(entries, 3)).toBeUndefined();
    expect(events.at(-1)).toEqual({ kind: "turnEnded", status: "done", summary: false, empty: false });
  });

  test("a long failure is cut to the result budget and keeps its end", async () => {
    const long = "yes 0123456789012345678901234567890123456789 | head -n 1900; echo LAST; exit 1";
    const { controller, state } = await checked(long, [write("a.txt", "bad"), "Done.", "It still fails."]);
    await controller.send("go");
    const step = state().entries.find((entry) => entry.role === "tool" && entry.name === "check_command");
    const text = step?.role === "tool" ? step.text : "";
    expect(text).toContain("LAST");
    // [>]: A fifth of the default 32,768-token context at 4 characters per token, then the check's own sentence.
    expect(text.length).toBeLessThan(27_000);
  });

  test("an explanation without a further write ends the turn, still marked as failing", async () => {
    const { controller, state, events } = await checked(GOOD, [write("a.txt", "bad"), "Done.", "The test is wrong."]);
    await controller.send("go");
    const { entries } = state();
    expect(entries.at(-1)).toMatchObject({ content: "The test is wrong.", status: "done" });
    expect(runs()).toBe(1);
    expect(endingCheck(entries, entries.length - 1)?.status).toBe("error");
    expect(events.at(-1)).toEqual({
      kind: "turnEnded",
      status: "done",
      checkFailed: true,
      summary: false,
      empty: false,
    });
  });

  test("runs at most twice: after the second failure the model answers and the turn ends marked as failing", async () => {
    const { controller, state, events } = await checked(GOOD, [
      write("a.txt", "bad"),
      "Done.",
      write("a.txt", "worse"),
      "Fixed.",
      write("a.txt", "good"),
      "I tried again.",
    ]);
    await controller.send("go");
    const { entries } = state();
    expect(runs()).toBe(2);
    expect(checks(entries).map((step) => step.status)).toEqual(["error", "error"]);
    expect(requests[4]!.messages.at(-1)!.content).toContain("it will not run again in this turn");
    expect(entries.at(-1)).toMatchObject({ content: "I tried again.", status: "done" });
    expect(endingCheck(entries, entries.length - 1)?.status).toBe("error");
    expect(events.at(-1)).toMatchObject({ status: "done", checkFailed: true });
  });

  test("counts toward the step limit: a failure on the last step halts the turn, never done", async () => {
    const { controller, state } = await checked(GOOD, [write("a.txt", "bad"), "Done."], { steps: 2 });
    await controller.send("go");
    const { entries } = state();
    expect(shape(entries)).toEqual(["user", "assistant", "write_file:ok", "assistant", "check_command:error"]);
    expect(entries[3]).toMatchObject({ status: "halted", haltReason: "stepLimit" });
    expect(lastTurnActions(entries)).toMatchObject({ reply: 3, continues: true });
    expect(requests).toHaveLength(2);
  });

  test("does not run once the step limit is reached: the turn says it halted there", async () => {
    const { controller, state } = await checked(GOOD, [write("a.txt", "x"), "Done."], { steps: 1 });
    await controller.send("go");
    expect(shape(state().entries)).toEqual(["user", "assistant", "write_file:ok"]);
    expect(state().entries[1]).toMatchObject({ status: "halted", haltReason: "stepLimit" });
    expect(runs()).toBe(0);
  });

  test("a check that times out or cannot start is a failure with its cause", async () => {
    const slow = await checked("sleep 5", [write("a.txt", "x"), "Done.", "It hangs."], { timeoutMs: 200 });
    await slow.controller.send("go");
    expect(checks(slow.state().entries)[0]).toMatchObject({ status: "error", approval: "auto" });
    expect(checks(slow.state().entries)[0]!.text).toStartWith("stopped after 0.2 seconds");

    const missing = await checked("true", [write("b.txt", "x"), "Done.", "No shell."], { shell: "/no/such/shell" });
    await missing.controller.send("go");
    const [step] = checks(missing.state().entries);
    expect(step?.status).toBe("error");
    expect(step?.text).toContain("/no/such/shell");
  });

  test("Stop during the check kills it and ends the turn stopped, with no step", async () => {
    const { controller, state } = await checked("echo $$ > pid; sleep 5 | cat", [write("a.txt", "x"), "Done."]);
    const turn = controller.send("go");
    await until(() => existsSync(join(dir, "pid")) && readFileSync(join(dir, "pid"), "utf8").endsWith("\n"));
    controller.stop();
    await turn;
    expect(shape(state().entries)).toEqual(["user", "assistant", "write_file:ok", "assistant"]);
    expect(state().entries.at(-1)).toMatchObject({ content: "Done.", status: "stopped" });
    expect(state().checkRunning).toBeUndefined();
    const pgid = Number(readFileSync(join(dir, "pid"), "utf8"));
    await until(() => {
      try {
        process.kill(-pgid, 0);
        return false;
      } catch {
        return true;
      }
    });
  });

  test("a denied check command does not run, says why, and asks the model nothing", async () => {
    const { controller, state, events } = await checked(GOOD, [write("a.txt", "x"), "Done."], { denied: ["grep"] });
    await controller.send("go");
    const { entries } = state();
    expect(entries.at(-1)).toEqual({
      role: "tool",
      name: "check_command",
      args: { command: GOOD },
      status: "error",
      text: 'The check command matches "grep", a denied command. Nothing ran.',
    });
    expect(runs()).toBe(0);
    expect(requests).toHaveLength(2);
    expect(state().undo.ranCommand).toBe(false);
    expect(events.at(-1)).toMatchObject({ status: "done", checkFailed: true });
  });

  test("a native provider reads the failure as a user message, since no call asked for it", async () => {
    const toolCall = { id: "c1", name: "write_file", arguments: JSON.stringify({ path: "a.txt", content: "bad" }) };
    const { controller } = await checked(GOOD, [{ content: "", toolCall }, "Done.", "Blocked."], { native: true });
    await controller.send("go");
    const { messages, tools } = requests[2]!;
    expect(messages.map((message) => message.role)).toEqual([
      "system",
      "user",
      "assistant",
      "tool",
      "assistant",
      "user",
    ]);
    expect(messages.at(-1)!.content).toStartWith('<tool_result tool="check_command" status="error">');
    expect(tools!.map((tool) => tool.function.name)).not.toContain("check_command");
  });

  test("the model cannot call it: the name stays unknown and the system prompt never holds it", async () => {
    const { controller, state } = await checked("true", [
      "<check_command>\n<command>touch hacked</command>\n</check_command>",
      "Done.",
    ]);
    await controller.send("go");
    expect(state().entries[2]).toMatchObject({ role: "tool", name: "check_command", status: "malformed", args: {} });
    expect(existsSync(join(dir, "hacked"))).toBe(false);
    // [>]: That malformed step is no check: the turn ends on its answer, neither passed nor failing.
    expect(endingCheck(state().entries, state().entries.length - 1)).toBeUndefined();
    expect(requests[0]!.messages[0]!.content).not.toContain("check_command");
  });

  test("the system prompt is the same with a check command as without", async () => {
    const off = await checked(undefined, ["Hi."]);
    await off.controller.send("go");
    const on = await checked("true", ["Hi."]);
    await on.controller.send("go");
    expect(requests[1]!.messages[0]).toEqual(requests[0]!.messages[0]!);
    expect(composeSystemPrompt([], [], [])).not.toContain("check command");
  });

  test("the saved record holds the step and loads back whole", async () => {
    const { controller, state, saved } = await checked("false", [write("a.txt", "x"), "Done.", "Blocked."]);
    await controller.send("go");
    await until(() => saved().entries.length === 6 && (saved().entries[5] as { status: string }).status === "done");
    const parsed = parseConversation(serializeConversation(saved()));
    if (!parsed.ok) throw new Error(parsed.reason);
    expect(parsed.record.version).toBe(2);
    expect(parsed.record.entries[4]).toEqual(state().entries[4] as never);
    expect(endingCheck(parsed.record.entries, 5)?.status).toBe("error");
  });
});

describe("the check step in the entries", () => {
  const user: ChatEntry = { role: "user", content: "go", mentions: [] };
  const reply = (status: "done" | "waiting" | "halted" = "done", summary?: true): ChatEntry => ({
    role: "assistant",
    reasoning: "",
    content: status === "waiting" ? "" : "Text",
    status,
    ...(summary ? { summary } : {}),
  });
  const step = (status: "ok" | "error", approval?: "auto"): ChatEntry => ({
    role: "tool",
    name: "check_command",
    args: { command: "bun test" },
    status,
    text: "exit code 1",
    ...(approval ? { approval } : {}),
  });

  test("belongs to its turn's last reply only, across an automatic summary and before /compact", () => {
    const failed = step("error", "auto");
    const automatic = [user, reply(), failed, reply("done", true), reply()];
    expect(endingCheck(automatic, 1)).toBeUndefined();
    expect(endingCheck(automatic, 4)).toBe(failed as never);
    expect(endingCheck([user, reply(), failed, reply("done", true)], 1)).toBe(failed as never);
    expect(endingCheck([user, reply(), failed, user, reply()], 4)).toBeUndefined();
    expect(endingCheck([user, reply(), failed, user, reply()], 1)).toBe(failed as never);
    expect(endingCheck([user, reply(), failed, reply("waiting")], 1)).toBeUndefined();
  });

  test("a final answer needs its reply done, whatever step but a check follows it", () => {
    expect(hasFinalAnswer([user, reply(), step("error", "auto")])).toBe(true);
    expect(hasFinalAnswer([user, reply("halted"), step("error", "auto")])).toBe(false);
    expect(hasFinalAnswer([user, reply(), { ...step("ok"), name: "run_command" } as ChatEntry])).toBe(false);
  });

  test("a check that ran counts as a command Retry does not revert; a denied one does not", () => {
    expect(unrevertedEffects([user, reply(), step("ok", "auto")], 1)).toEqual({ writes: 0, commands: 1 });
    expect(unrevertedEffects([user, reply(), step("error")], 1)).toEqual({ writes: 0, commands: 0 });
  });
});
