import { afterAll, afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describeToolStep } from "../webview/text";
import type { SettingMode } from "./approval";
import { ChatController } from "./chatController";
import { memoryFiles } from "./conversationFixture";
import { ConversationStore } from "./conversationStore";
import { ErrorWatch, type FileDiagnostics, reportingApplier, type WatchTiming } from "./errorReport";
import type { Diagnostic } from "./problems";
import type { ChatState } from "./protocol";
import { ProviderSupport } from "./providerSupport";
import { recordingApplier } from "./recordedChanges";
import { workspaceToolRunner } from "./toolRunner";
import { approvalApplier, fileApplier, type PlannedChange, type WriteApprovalHost } from "./writeTools";

const problem = (path: string, line: number, message: string, more: Partial<Diagnostic> = {}): Diagnostic => ({
  scheme: "file",
  path,
  line,
  character: 0,
  severity: "error",
  message,
  source: "ts",
  ...more,
});

/** Replies still to send, one per request, and the body of each request received. */
let replies: string[] = [];
let requests: { messages: { role: string; content: string }[] }[] = [];
const server = Bun.serve({
  port: 0,
  async fetch(request) {
    if (new URL(request.url).pathname.endsWith("/models")) return Response.json({ data: [{ id: "m" }] });
    requests.push((await request.json()) as (typeof requests)[number]);
    const delta = { content: replies.shift() ?? "Done." };
    return new Response(`data: ${JSON.stringify({ choices: [{ delta }] })}\n\ndata: [DONE]\n\n`, {
      headers: { "content-type": "text/event-stream" },
    });
  },
});
afterAll(() => server.stop(true));

async function until(met: () => boolean): Promise<void> {
  for (let waited = 0; !met(); waited += 5) {
    if (waited > 2000) throw new Error("timed out");
    await Bun.sleep(5);
  }
}

describe("errors after a write, through the chat controller", () => {
  let dir = "";
  beforeEach(() => {
    dir = realpathSync(mkdtempSync(join(tmpdir(), "broke-code-errors-")));
    replies = [];
    requests = [];
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));
  const file = (name: string) => join(dir, name);
  const text = (name: string) => readFileSync(file(name), "utf8");
  const writeCall = (path: string, content: string) =>
    `<write_file>\n<path>${path}</path>\n<content>\n${content}\n</content>\n</write_file>`;
  const editCall = (path: string, old: string, replacement: string) =>
    `<edit_file>\n<path>${path}</path>\n<old>${old}</old>\n<new>${replacement}</new>\n</edit_file>`;

  /**
   * Controller over the temporary workspace, writes wired as the extension wires them, over an editor that loads a file
   * from disk when it is opened. Its language service reports one error per line holding `bad`, the line its message,
   * and one warning per line holding `odd`, unless `analyzes` refuses the text. The quiet time passes at once; the time
   * limit only with `expire`. In a `language` that is asked, the service reports nothing by itself, as for a file with no
   * tab: `ask` gives the same errors, and the editor reads a written file again only a moment after the write.
   */
  async function chat(
    options: {
      mode?: SettingMode;
      language?: string;
      analyzes?: (text: string) => boolean;
      port?: Partial<FileDiagnostics>;
      hasUnsavedChanges?: () => boolean;
    } = {},
  ) {
    const texts = new Map<string, string>();
    const listeners = new Set<() => void>();
    const limits = new Set<() => void>();
    const calls = { opened: 0, asked: [] as string[] };
    const language = options.language ?? "python";
    const asked = /^(type|java)script(react)?$/.test(language);
    const textListeners = new Set<() => void>();
    const load = (path: string) => {
      const loaded = readFileSync(path, "utf8");
      texts.set(path, loaded);
      for (const listener of textListeners) listener();
      return loaded;
    };
    const port: FileDiagnostics = {
      open: async (path) => {
        calls.opened++;
        if (asked && texts.has(path)) setTimeout(() => load(path), 10);
        else {
          const loaded = load(path);
          if (!asked && (options.analyzes?.(loaded) ?? true)) for (const listener of listeners) listener();
        }
        return language;
      },
      text: (path) => texts.get(path),
      ask: async (path) => {
        const loaded = texts.get(path)!;
        calls.asked.push(loaded);
        return loaded.split("\n").flatMap((line, index) => (line.includes("bad") ? [problem(path, index, line)] : []));
      },
      read: (path) =>
        (texts.get(path) ?? "")
          .split("\n")
          .flatMap((line, index) => [
            ...(line.includes("bad") ? [problem(path, index, line)] : []),
            ...(line.includes("odd") ? [problem(path, index, line, { severity: "warning" })] : []),
          ]),
      onDiagnostics: (_path, listener) => {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
      onText: (_path, listener) => {
        textListeners.add(listener);
        return () => textListeners.delete(listener);
      },
      ...options.port,
    };
    const timing: WatchTiming = {
      quietMs: 1,
      limitMs: 2,
      setTimer: (run, ms) => {
        let live = true;
        const fire = () => {
          if (live) run();
        };
        if (ms === 1) queueMicrotask(fire);
        else limits.add(fire);
        return () => {
          live = false;
          limits.delete(fire);
        };
      },
    };
    const roots = [{ name: "ws", path: dir }];
    const host: WriteApprovalHost = {
      preview: async () => ({ show: async () => {}, close: async () => {} }),
      hasUnsavedChanges: async () => options.hasUnsavedChanges?.() ?? false,
    };
    const runner = workspaceToolRunner(
      () => roots,
      { ripgrepCandidates: [] },
      (current, context) =>
        reportingApplier(
          (requestApproval) =>
            approvalApplier(recordingApplier(fileApplier(current), context.changes), host, requestApproval),
          { roots: current, diagnostics: port, context, timing },
        ),
    );
    const controller = new ChatController({
      apiKeys: { get: async () => undefined },
      workspaceState: { get: () => undefined, update: async () => {} },
      publish: () => {},
      mentions: { read: async (path) => Promise.reject(new Error(`unexpected mention ${path}`)) },
      store: new ConversationStore(memoryFiles()),
      providerSupport: new ProviderSupport(),
      tools: runner,
      instructions: { read: async () => [] },
      skills: { read: async () => ({ skills: [], warnings: [] }) },
      settingMode: () => options.mode ?? "ask",
      undo: { roots: () => roots, hasUnsavedChanges: async () => false },
      codeMode: {
        scriptEnv: async () => ({ runtime: [realpathSync(process.execPath)], environment: {}, readable: [] }),
      },
    });
    const state = (): ChatState => controller.snapshot;
    controller.setProviders({
      providers: [{ name: "Agent", baseUrl: `http://localhost:${server.port}/v1` }],
      skipped: [],
    });
    await until(() => state().model === "m");
    /** Send a message and, in Ask, accept the change its first reply proposes. */
    const accept = async () => {
      const turn = controller.send("change it");
      await until(() => state().approval !== undefined);
      controller.approve(state().approval!.id);
      return turn;
    };
    const step = (name = "write") => {
      const found = state().entries.find((entry) => entry.role === "tool" && entry.name.startsWith(name));
      if (found?.role !== "tool") throw new Error("no such step");
      return found;
    };
    const waiting = () => limits.size > 0;
    const expire = () => {
      for (const fire of [...limits]) fire();
    };
    return { controller, state, accept, step, calls, listeners, waiting, expire };
  }

  test("lists the errors new since the change and counts those already there, whose lines moved", async () => {
    writeFileSync(file("a.ts"), "bad old\nodd\nend\n");
    replies = [writeCall("a.ts", "first\nbad new\nbad old\nodd\nend")];
    const { accept, step, listeners } = await chat();
    await accept();

    const report = [
      "write_file: replaced a.ts.",
      "New errors VS Code reports in this file since the change: 1",
      "a.ts:2:1 error bad new (ts)",
      "Errors already there before the change: 1",
    ].join("\n");
    expect(step()).toMatchObject({ status: "ok", text: report, lines: { added: 2, removed: 0 } });
    expect(requests[1]!.messages.at(-1)!.content).toBe(
      `<tool_result tool="write_file" status="ok">\n${report}\n</tool_result>`,
    );
    expect(describeToolStep(step())).toBe("ok, +2 \u22120");
    expect(listeners.size).toBe(0);
  });

  test("adds nothing when no error is new", async () => {
    writeFileSync(file("a.ts"), "bad old\nend\n");
    replies = [editCall("a.ts", "end", "odd")];
    const { accept, step } = await chat();
    await accept();
    expect(step("edit").text).toBe("edit_file: replaced the passage in a.ts.");
  });

  test("a second error of the same message is new", async () => {
    writeFileSync(file("a.ts"), "bad\nend\n");
    replies = [editCall("a.ts", "end", "bad")];
    const { accept, step } = await chat();
    await accept();
    expect(step("edit").text).toContain("since the change: 1\na.ts:2:1 error bad (ts)\nErrors already there");
  });

  test("never calls an error new when the errors before the change had not settled", async () => {
    writeFileSync(file("a.ts"), "bad old\nend\n");
    replies = [editCall("a.ts", "end", "bad new")];
    const { accept, step } = await chat({ analyzes: (loaded) => loaded.includes("new") });
    await accept();
    expect(step("edit").text).toBe(
      [
        "edit_file: replaced the passage in a.ts.",
        "Errors VS Code reports in this file (some may have been there before the change): 2",
        "a.ts:1:1 error bad old (ts)",
        "a.ts:2:1 error bad new (ts)",
      ].join("\n"),
    );
  });

  test("a created file's errors are all new, and the list stops at 20", async () => {
    replies = [writeCall("a.ts", Array.from({ length: 23 }, (_, index) => `bad ${index}`).join("\n"))];
    const { controller, step, calls } = await chat({ mode: "autoEdit" });
    await controller.send("create it");
    const lines = step().text.split("\n");
    expect(lines.slice(0, 3)).toEqual([
      "write_file: created a.ts.",
      "New errors VS Code reports in this file since the change: 23",
      "a.ts:1:1 error bad 0 (ts)",
    ]);
    expect(lines.slice(-2)).toEqual(["a.ts:20:1 error bad 19 (ts)", "[3 more errors not shown]"]);
    // [>]: Only after the write: there was no file to open before it.
    expect(calls.opened).toBe(1);
  });

  test("adds nothing, not even that the file is clean, when VS Code reports nothing in time", async () => {
    writeFileSync(file("a.ts"), "old\n");
    replies = [writeCall("a.ts", "bad")];
    const { controller, step, waiting, expire } = await chat({ mode: "autoEdit", analyzes: () => false });
    const turn = controller.send("change it");
    await until(waiting);
    expire();
    await turn;
    expect(step()).toMatchObject({ status: "ok", text: "write_file: replaced a.ts." });
  });

  test("Stop during the wait ends the turn at once, and the written change can be undone", async () => {
    writeFileSync(file("a.ts"), "old\n");
    replies = [writeCall("a.ts", "bad")];
    const { controller, state, waiting, listeners } = await chat({ mode: "autoEdit", analyzes: () => false });
    const turn = controller.send("change it");
    await until(waiting);
    controller.stop();
    await turn;
    expect(state().entries.at(-1)).toMatchObject({ role: "assistant", status: "stopped" });
    expect(requests).toHaveLength(1);
    await until(() => !waiting() && listeners.size === 0);
    expect(text("a.ts")).toBe("bad\n");
    await controller.undoChanges();
    expect(text("a.ts")).toBe("old\n");
  });

  test.each(["typescript", "typescriptreact", "javascript", "javascriptreact"])(
    "asks for the errors of a %s file before the write and once the editor holds the new text, with no diagnostics event",
    async (language) => {
      writeFileSync(file("a.ts"), "bad old\nend\n");
      replies = [editCall("a.ts", "end", "bad new")];
      const { controller, step, calls, waiting } = await chat({ mode: "autoEdit", language });
      await controller.send("change it");
      expect(step("edit").text).toBe(
        [
          "edit_file: replaced the passage in a.ts.",
          "New errors VS Code reports in this file since the change: 1",
          "a.ts:2:1 error bad new (ts)",
          "Errors already there before the change: 1",
        ].join("\n"),
      );
      expect(calls.asked).toEqual(["bad old\nend\n", "bad old\nbad new\n"]);
      expect(waiting()).toBe(false);
    },
  );

  test("a created TypeScript file is asked for once, and all its errors are new", async () => {
    replies = [writeCall("a.ts", "bad")];
    const { controller, step, calls } = await chat({ mode: "autoEdit", language: "typescript" });
    await controller.send("create it");
    expect(step().text).toContain(
      "New errors VS Code reports in this file since the change: 1\na.ts:1:1 error bad (ts)",
    );
    expect(calls.asked).toEqual(["bad\n"]);
  });

  test("a TypeScript file whose errors are not answered gets no report, and is written at once", async () => {
    const logged = spyOn(console, "error").mockImplementation(() => {});
    try {
      for (const ask of [async () => undefined, () => Promise.reject(new Error("command not found"))]) {
        writeFileSync(file("a.ts"), "old\n");
        replies = [writeCall("a.ts", "bad")];
        const { controller, step } = await chat({ mode: "autoEdit", language: "typescript", port: { ask } });
        await controller.send("change it");
        expect(step()).toMatchObject({ status: "ok", text: "write_file: replaced a.ts." });
        expect(text("a.ts")).toBe("bad\n");
      }
      expect(logged).toHaveBeenCalledTimes(1);
    } finally {
      logged.mockRestore();
    }
  });

  test("an answer that outlasts the limit before the write leaves those errors unknown, and is cancelled", async () => {
    writeFileSync(file("a.ts"), "bad old\nend\n");
    replies = [editCall("a.ts", "end", "bad new")];
    const signals: AbortSignal[] = [];
    const ask: FileDiagnostics["ask"] = (path, signal) => {
      signals.push(signal);
      return signals.length === 1 ? new Promise(() => {}) : Promise.resolve([problem(path, 0, "bad old")]);
    };
    const { controller, step, expire } = await chat({ mode: "autoEdit", language: "typescript", port: { ask } });
    const turn = controller.send("change it");
    await until(() => signals.length === 1);
    expect(text("a.ts")).toBe("bad old\nend\n");
    expire();
    await turn;
    expect(signals[0]!.aborted).toBe(true);
    expect(step("edit").text).toContain("(some may have been there before the change): 1\na.ts:1:1 error bad old (ts)");
  });

  test("Stop while the errors before the write are asked for writes nothing", async () => {
    writeFileSync(file("a.ts"), "old\n");
    replies = [writeCall("a.ts", "bad")];
    let asked: AbortSignal | undefined;
    const ask: FileDiagnostics["ask"] = (_path, signal) => {
      asked = signal;
      return new Promise(() => {});
    };
    const { controller, listeners } = await chat({ mode: "autoEdit", language: "typescript", port: { ask } });
    const turn = controller.send("change it");
    await until(() => asked !== undefined);
    controller.stop();
    await turn;
    await until(() => listeners.size === 0);
    expect(asked!.aborted).toBe(true);
    expect(text("a.ts")).toBe("old\n");
  });

  test("text typed in the editor while the errors before the write are asked for refuses the change", async () => {
    writeFileSync(file("a.ts"), "old\n");
    replies = [writeCall("a.ts", "bad")];
    let typed = false;
    const ask: FileDiagnostics["ask"] = async () => {
      typed = true;
      return [];
    };
    const { controller, step } = await chat({
      mode: "autoEdit",
      language: "typescript",
      port: { ask },
      hasUnsavedChanges: () => typed,
    });
    await controller.send("change it");
    expect(step().text).toContain("the file has unsaved changes in the editor");
    expect(text("a.ts")).toBe("old\n");
  });

  test("a plain text file is not waited for", async () => {
    writeFileSync(file("notes.txt"), "old\n");
    replies = [writeCall("notes.txt", "bad")];
    const { controller, step } = await chat({ mode: "autoEdit", language: "plaintext", analyzes: () => false });
    // [>]: Nothing expires the time limit here: a wait would never end.
    await controller.send("change it");
    expect(step().text).toBe("write_file: replaced notes.txt.");
  });

  test("a change of line breaks alone is neither waited for nor reported", async () => {
    writeFileSync(file("a.py"), "bad\r\n");
    const { accept, step, calls } = await chat();
    replies = [writeCall("a.py", "bad")];
    await accept();
    expect(text("a.py")).toBe("bad\n");
    expect(step().text).toBe("write_file: replaced a.py.");
    expect(calls.opened).toBe(0);
  });

  test("of two errors that read the same, the one whose own line did not change is not new", async () => {
    writeFileSync(file("a.json"), '{\n  "a": 1,\n  "b": 2,\n  "c": bad\n}\n');
    replies = [editCall("a.json", '"a": 1', '"a": bad')];
    const read: FileDiagnostics["read"] = (path) =>
      readFileSync(path, "utf8")
        .split("\n")
        .flatMap((line, index) => (line.includes("bad") ? [problem(path, index, "Value expected")] : []));
    const { accept, step } = await chat({ port: { read } });
    await accept();
    expect(step("edit").text).toContain(
      "since the change: 1\na.json:2:1 error Value expected (ts)\nErrors already there before the change: 1",
    );
  });

  test("an old error whose own line the change rewrote is not new", async () => {
    writeFileSync(file("a.json"), '{\n  "a": bad\n}\n');
    replies = [editCall("a.json", '"a"', '"renamed"')];
    const read: FileDiagnostics["read"] = (path) => [problem(path, 1, "Value expected")];
    const { accept, step } = await chat({ port: { read } });
    await accept();
    expect(step("edit").text).toBe("edit_file: replaced the passage in a.json.");
  });

  const broken: [string, Partial<FileDiagnostics>][] = [
    ["open", { open: () => Promise.reject(new Error("boom")) }],
    [
      "text",
      {
        text: () => {
          throw new Error("boom");
        },
      },
    ],
    [
      "read",
      {
        read: () => {
          throw new Error("boom");
        },
      },
    ],
    [
      "onDiagnostics",
      {
        onDiagnostics: () => {
          throw new Error("boom");
        },
      },
    ],
    [
      "onText",
      {
        onText: () => {
          throw new Error("boom");
        },
      },
    ],
  ];
  test.each(broken)("a port whose %s fails is logged and leaves the result as it was", async (_name, port) => {
    const logged = spyOn(console, "error").mockImplementation(() => {});
    try {
      writeFileSync(file("a.ts"), "old\n");
      replies = [writeCall("a.ts", "bad")];
      const { accept, step, listeners } = await chat({ port });
      await accept();
      expect(step()).toMatchObject({ status: "ok", text: "write_file: replaced a.ts." });
      expect(text("a.ts")).toBe("bad\n");
      expect(logged).toHaveBeenCalled();
      expect(listeners.size).toBe(0);
    } finally {
      logged.mockRestore();
    }
  });

  test("a rejected change, one already written, and a failed one add nothing", async () => {
    writeFileSync(file("a.ts"), "bad\n");
    replies = [writeCall("a.ts", "bad new")];
    const rejected = await chat();
    const turn = rejected.controller.send("change it");
    await until(() => rejected.state().approval !== undefined);
    rejected.controller.reject(rejected.state().approval!.id);
    await turn;
    expect(rejected.step()).toMatchObject({ status: "error", text: "The user rejected this change." });
    expect(rejected.listeners.size).toBe(0);

    replies = [writeCall("a.ts", "bad")];
    const same = await chat({ mode: "autoEdit" });
    await same.controller.send("change it");
    expect(same.step()).toMatchObject({ status: "ok", text: "write_file: a.ts already holds this change." });
    expect(same.calls.opened).toBe(0);

    replies = [writeCall("a.ts", "bad new")];
    const failed = await chat();
    const failing = failed.controller.send("change it");
    await until(() => failed.state().approval !== undefined);
    writeFileSync(file("a.ts"), "bad by hand\n");
    failed.controller.approve(failed.state().approval!.id);
    await failing;
    expect(failed.step().status).toBe("error");
    expect(failed.step().text).toBe("write_file: a.ts: the file changed since this change was planned. Read it again.");
  });

  test("a script's write is not checked: its result is the tool's own", async () => {
    const code = 'console.log(await write_file({ path: "a.ts", content: "bad" }));';
    replies = [`<run_script>\n<code>\n${code}\n</code>\n</run_script>`];
    const { controller, step, calls } = await chat({ mode: "autoEdit" });
    await controller.send("script it");
    expect(existsSync(file("a.ts"))).toBe(true);
    expect(step("run_script").text).toBe("write_file: created a.ts.");
    expect(step("write").text).toBe("write_file: created a.ts.");
    expect(calls.opened).toBe(0);
  });
});

describe("ErrorWatch", () => {
  const change: PlannedChange = {
    tool: "edit_file",
    path: "a.ts",
    target: "/ws/a.ts",
    before: "one\n",
    after: "two\n",
  };

  /** A watch over an editor and a clock the test moves by hand. */
  function watched(
    shown: string | undefined,
    held: Diagnostic[] = [],
    planned = change,
    open: FileDiagnostics["open"] = async () => "python",
    answer?: Diagnostic[],
    stopFails = false,
  ) {
    const editor = { text: shown, held, listener: () => {}, textListener: () => {} };
    const stopped: string[] = [];
    let now = 0;
    const timers = new Set<{ at: number; run: () => void }>();
    const watch = new ErrorWatch(
      {
        open,
        text: () => editor.text,
        read: () => editor.held,
        onDiagnostics: (_path, listener) => {
          editor.listener = listener;
          return () => {
            stopped.push("diagnostics");
            if (stopFails) throw new Error("boom");
          };
        },
        onText: (_path, listener) => {
          editor.textListener = listener;
          return () => stopped.push("text");
        },
        ask: async () => answer,
      },
      planned,
      new AbortController().signal,
      {
        quietMs: 300,
        limitMs: 2000,
        setTimer: (run, ms) => {
          const timer = { at: now + ms, run };
          timers.add(timer);
          return () => timers.delete(timer);
        },
      },
    );
    const advance = (ms: number) => {
      now += ms;
      for (const timer of [...timers].sort((a, b) => a.at - b.at)) {
        if (timer.at <= now && timers.delete(timer)) timer.run();
      }
    };
    const report = (text: string, diagnostics: Diagnostic[]) => {
      editor.text = text;
      editor.held = diagnostics;
      editor.listener();
    };
    /** The errors after the write, and whether the wait has ended. */
    const after = () => {
      const wait = { ended: false, result: undefined as Awaited<ReturnType<ErrorWatch["errorsAfter"]>> };
      const done = watch.errorsAfter().then((result) => {
        Object.assign(wait, { ended: true, result });
      });
      return { wait, done };
    };
    return { watch, editor, advance, report, after, timers, stopped };
  }
  const old = problem("/ws/a.ts", 0, "old");
  const fresh = problem("/ws/a.ts", 4, "fresh");

  test("waits for 300 ms of quiet after the last report on the new text", async () => {
    const { watch, advance, report, after } = watched("one\n", [old]);
    watch.start();
    await watch.takeBefore();
    const { wait, done } = after();
    report("two\n", [old]);
    advance(299);
    report("two\n", [old, fresh]);
    advance(299);
    await Bun.sleep(0);
    expect(wait.ended).toBe(false);
    advance(1);
    await done;
    expect(wait.result).toEqual({ before: [old], after: [old, fresh] });
  });

  test("a report on the text from before the write does not count", async () => {
    const { watch, advance, report, after } = watched("one\n", [old]);
    watch.start();
    await watch.takeBefore();
    const { wait, done } = after();
    report("one\n", [old, fresh]);
    advance(1999);
    await Bun.sleep(0);
    expect(wait.ended).toBe(false);
    advance(1);
    await done;
    expect(wait.result).toBeUndefined();
  });

  test("reports that never go quiet are unknown after 2 seconds", async () => {
    const { watch, advance, report, after } = watched("one\n");
    watch.start();
    await watch.takeBefore();
    const { wait, done } = after();
    for (let passed = 0; passed < 2000; passed += 200) {
      report("two\n", [fresh]);
      advance(200);
    }
    await done;
    expect(wait.result).toBeUndefined();
  });

  test("the errors before are known once reported and quiet, never while reports still come or the file is closed", async () => {
    for (const [quiet, closed, before] of [
      [300, false, [old]],
      [299, false, undefined],
      [300, true, undefined],
    ] as const) {
      const { watch, editor, advance, report, after } = watched(undefined);
      watch.start();
      report("one\n", [old]);
      advance(quiet);
      if (closed) editor.text = undefined;
      await watch.takeBefore();
      const { wait, done } = after();
      report("two\n", [fresh]);
      advance(300);
      await done;
      expect(wait.result).toEqual({ before: before && [...before], after: [fresh] });
    }
  });

  test("compares texts whatever their line breaks and byte order mark, as the editor holds them", async () => {
    const planned = { ...change, before: "\uFEFFone\r\n", after: "\uFEFFtwo\r\nx\n" };
    const { watch, advance, report, after } = watched("one\r\n", [old], planned);
    watch.start();
    await watch.takeBefore();
    const { wait, done } = after();
    report("two\r\nx\r\n", [fresh]);
    advance(300);
    await done;
    expect(wait.result).toEqual({ before: [old], after: [fresh] });
  });

  test("a file that opens after the limit does not take the place of the wait after the write", async () => {
    const opens: ((language: string) => void)[] = [];
    const open = () => new Promise<string>((resolve) => opens.push(resolve));
    const { watch, editor, advance, after } = watched("one\n", [], change, open, [fresh]);
    watch.start();
    const taken = watch.takeBefore();
    advance(2000);
    await taken;
    const { wait, done } = after();
    opens[1]!("typescript");
    await Bun.sleep(0);
    opens[0]!("typescript");
    await Bun.sleep(0);
    editor.text = "two\n";
    editor.textListener();
    await Bun.sleep(0);
    advance(2000);
    await done;
    expect(wait.result).toEqual({ before: undefined, after: [fresh] });
  });

  test("stops every listener, also when stopping one fails", () => {
    const logged = spyOn(console, "error").mockImplementation(() => {});
    try {
      const { watch, stopped } = watched("one\n", [], change, undefined, undefined, true);
      watch.start();
      watch.dispose();
      expect(stopped).toEqual(["diagnostics", "text"]);
    } finally {
      logged.mockRestore();
    }
  });

  test("knows no errors when an open fails or outlasts the 2 seconds, and takes none before the first ends", async () => {
    const logged = spyOn(console, "error").mockImplementation(() => {});
    try {
      for (const outcome of ["succeeds", "fails", "never answers"] as const) {
        const opens: { resolve: (language: string) => void; reject: (error: Error) => void }[] = [];
        const open = () => new Promise<string>((resolve, reject) => opens.push({ resolve, reject }));
        const { watch, advance, report, after } = watched("one\n", [old], change, open);
        watch.start();
        const taken = watch.takeBefore();
        opens[0]!.resolve("python");
        await taken;
        const { wait, done } = after();
        report("two\n", [fresh]);
        advance(300);
        await Bun.sleep(0);
        expect(wait.ended).toBe(false);
        if (outcome === "succeeds") opens[1]!.resolve("python");
        else if (outcome === "fails") opens[1]!.reject(new Error("boom"));
        else advance(1700);
        await done;
        expect(wait.result).toEqual(outcome === "succeeds" ? { before: [old], after: [fresh] } : undefined);
      }
    } finally {
      logged.mockRestore();
    }
  });

  test("leaves no timer behind once disposed", async () => {
    const { watch, report, timers } = watched("one\n");
    watch.start();
    report("one\n", []);
    expect(timers.size).toBe(1);
    watch.dispose();
    expect(timers.size).toBe(0);
  });
});
