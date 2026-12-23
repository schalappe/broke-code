import { afterAll, afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ChatController } from "./chatController";
import { TemporaryOutputFiles } from "./commandOutput";
import { ConversationStore } from "./conversationStore";
import { DEFAULT_CONTEXT_SIZE, parseLimits, resultBudget } from "./limits";
import type { ChatState } from "./protocol";
import { ProviderSupport } from "./providerSupport";
import { endOf, firstLines, fitResult, leadingLines, startOf } from "./resultBudget";
import { workspaceToolRunner } from "./toolRunner";
import { ripgrepCandidates, type ToolCall } from "./tools";
import { fileApplier } from "./writeTools";

/** What the model answers a request with, from the content of the request's last message. */
type Reply = (last: string) => { content: string; promptTokens?: number };

const replies = new Map<string, Reply>();
/** The messages of each chat request, by path prefix. */
const requests = new Map<string, { content: string }[][]>();
const server = Bun.serve({
  port: 0,
  async fetch(request) {
    const path = new URL(request.url).pathname;
    const prefix = path.split("/")[1]!;
    if (path.endsWith("/models")) return Response.json({ data: [{ id: "m" }] });
    const { messages } = (await request.json()) as { messages: { content: string }[] };
    requests.set(prefix, [...(requests.get(prefix) ?? []), messages]);
    const { content, promptTokens } = replies.get(prefix)!(messages.at(-1)!.content);
    const events: unknown[] = [{ choices: [{ delta: { content } }] }];
    if (promptTokens) events.push({ choices: [], usage: { prompt_tokens: promptTokens, completion_tokens: 1 } });
    const lines = events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join("");
    return new Response(`${lines}data: [DONE]\n\n`, { headers: { "content-type": "text/event-stream" } });
  },
});
afterAll(() => server.stop(true));

/** The budget of a model absent from the table that no reply taught a ratio: 26,214 characters. */
const BUDGET = resultBudget(DEFAULT_CONTEXT_SIZE, 4);

/** `count` lines of 58 characters, each naming its number: with its line break, about 14.75 tokens each at 4. */
const codeLines = (count: number) =>
  Array.from({ length: count }, (_, index) => `const value${index + 1} = compute(${index + 1});`.padEnd(58, "/"));

describe("a tool result in an agent turn", () => {
  let base = "";
  let workspace = "";
  let outputFiles: TemporaryOutputFiles;
  let turns = 0;
  beforeEach(() => {
    base = realpathSync(mkdtempSync(join(tmpdir(), "broke-code-budget-")));
    workspace = join(base, "ws");
    mkdirSync(workspace);
    outputFiles = new TemporaryOutputFiles(base);
  });
  afterEach(() => {
    outputFiles.dispose();
    rmSync(base, { recursive: true, force: true });
  });

  /** Run one agent turn over the real tools, commands accepted at once, and give its steps, last reply, and requests. */
  async function turn(reply: Reply | string[], contextSize?: number) {
    const prefix = `budget-${turns++}`;
    const script = Array.isArray(reply) ? [...reply] : undefined;
    replies.set(prefix, script ? () => ({ content: script.shift() ?? "Done." }) : (reply as Reply));
    const runner = workspaceToolRunner(
      () => [{ name: "ws", path: workspace }],
      { ripgrepCandidates: ripgrepCandidates(undefined, process.env.PATH) },
      (roots) => fileApplier(roots),
      () => ({ shell: "/bin/sh", timeoutMs: 10_000, outputFiles }),
    );
    const limits = parseLimits({ maxToolSteps: undefined, contextSizes: contextSize ? { m: contextSize } : {} });
    const runtime = realpathSync(process.execPath);
    const controller = new ChatController({
      apiKeys: { get: async () => undefined },
      workspaceState: { get: () => undefined, update: async () => {} },
      publish: () => {},
      mentions: {
        read: async (path) => {
          throw new Error(`unexpected mention ${path}`);
        },
      },
      store: new ConversationStore(undefined),
      providerSupport: new ProviderSupport(),
      tools: {
        tools: runner.tools,
        run: (call, context) => runner.run(call, { ...context, requestApproval: async () => ({ kind: "accept" }) }),
      },
      instructions: { read: async () => [] },
      skills: { read: async () => ({ skills: [], warnings: [] }) },
      limits: { read: () => limits },
      codeMode: { scriptEnv: async () => ({ runtime: [runtime], environment: {}, readable: [] }) },
    });
    const state = (): ChatState => controller.snapshot;
    try {
      controller.setProviders({
        providers: [{ name: "P", baseUrl: `http://localhost:${server.port}/${prefix}/v1` }],
        skipped: [],
      });
      for (let waited = 0; state().model !== "m"; waited += 5) {
        if (waited > 5000) throw new Error("the model was not listed");
        await Bun.sleep(5);
      }
      await controller.send("go");
      const entries = state().entries;
      const steps = entries.flatMap((entry) => (entry.role === "tool" && !entry.fromScript ? [entry] : []));
      return { steps, last: entries.at(-1), sent: requests.get(prefix)! };
    } finally {
      controller.dispose();
    }
  }

  const read = (path: string, start?: number) =>
    `<read_file>\n<path>${path}</path>\n${start ? `<start_line>${start}</start_line>\n` : ""}</read_file>`;
  const run = (command: string) => `<run_command>\n<command>${command}</command>\n</run_command>`;
  const script = (code: string) => `<run_script>\n<code>\n${code}\n</code>\n</run_script>`;

  test("a 2,000-line read leaves the turn running, and the model reads on to the end of the file", async () => {
    const lines = codeLines(2000);
    writeFileSync(join(workspace, "code.ts"), `${lines.join("\n")}\n`);
    let first = true;
    const { steps, last } = await turn((request) => {
      const next = /read on with start_line (\d+)\]/.exec(request)?.[1];
      if (next === undefined && !first) return { content: "Read it all." };
      first = false;
      return { content: read("code.ts", next === undefined ? undefined : Number(next)) };
    });
    expect(last).toMatchObject({ role: "assistant", content: "Read it all.", status: "done" });
    expect(steps.length).toBeGreaterThan(1);
    for (const step of steps) expect(step.text.length).toBeLessThanOrEqual(BUDGET);
    // [>]: The parts joined are the file: no line lost, none shown twice, none cut.
    const shown = steps.flatMap((step) => step.text.split("\n").filter((line) => line.startsWith("const value")));
    expect(shown).toEqual(lines);
  });

  test("three such reads in a row reach the model whole", async () => {
    for (const name of ["a.ts", "b.ts", "c.ts"]) writeFileSync(join(workspace, name), codeLines(2000).join("\n"));
    const { steps, last, sent } = await turn([read("a.ts"), read("b.ts"), read("c.ts")]);
    expect(last).toMatchObject({ content: "Done.", status: "done" });
    expect(steps).toHaveLength(3);
    const request = sent.at(-1)!.map((message) => message.content);
    for (const step of steps) {
      // [>]: Each uses most of its share: the budget is not met by showing almost nothing.
      expect(step.text.length).toBeGreaterThan(BUDGET - 200);
      expect(request.some((content) => content.includes(step.text))).toBe(true);
    }
  });

  test("a 262,144-token context reads 2,000 lines, the line cap the smaller one", async () => {
    const lines = codeLines(2500);
    writeFileSync(join(workspace, "code.ts"), lines.join("\n"));
    const { steps } = await turn([read("code.ts")], 262_144);
    expect(steps[0]?.text).toBe(
      `@code.ts (file, lines 1-2000 of 2500)\n\`\`\`\n${lines.slice(0, 2000).join("\n")}\n\`\`\`\n[truncated: 500 more lines not shown; read on with start_line 2001]`,
    );
  });

  test("a model whose reply taught a lower ratio gets a smaller result, from that same reply's call on", async () => {
    writeFileSync(join(workspace, "code.ts"), codeLines(2000).join("\n"));
    let first = true;
    const { steps } = await turn(() => {
      if (!first) return { content: "Done." };
      first = false;
      return { content: read("code.ts"), promptTokens: 20_000 };
    });
    const halved = resultBudget(DEFAULT_CONTEXT_SIZE, 2);
    expect(steps[0]?.text.length).toBeLessThanOrEqual(halved);
    expect(steps[0]?.text.length).toBeGreaterThan(halved - 200);
  });

  test("a line longer than the budget is cut with a note, and the reads go on after it", async () => {
    writeFileSync(join(workspace, "min.js"), `short\n${"x".repeat(100_000)}\nlast\n`);
    const { steps } = await turn([read("min.js"), read("min.js", 2), read("min.js", 3)]);
    const [before, long, after] = steps.map((step) => step.text);
    expect(before).toEndWith("short\n```\n[truncated: 2 more lines not shown; read on with start_line 2]");
    expect(long).toStartWith("@min.js (file, line 2 of 3)\n```\nxxx");
    expect(long!.length).toBeLessThanOrEqual(BUDGET);
    const shown = /x+/.exec(long!.slice(long!.indexOf("```")))![0].length;
    expect(long).toEndWith(
      `x\n\`\`\`\n[truncated: line 2 is cut after ${shown} of its 100000 characters, and read_file cannot show the rest of it; 1 more lines not shown; read on with start_line 3]`,
    );
    expect(after).toContain("(file, line 3 of 3)\n```\nlast\n```");
  });

  test("a line that fits alone shows whole when the line after it makes the fence too long", async () => {
    const line = "a".repeat(20_000);
    writeFileSync(join(workspace, "fence.md"), `${line}\n${"`".repeat(5000)}\n`);
    const { steps } = await turn([read("fence.md")]);
    expect(steps[0]?.text).toBe(
      `@fence.md (file, line 1 of 2)\n\`\`\`\n${line}\n\`\`\`\n[truncated: 1 more lines not shown; read on with start_line 2]`,
    );
  });

  test("a file of one long line says so, and names no line to read on from", async () => {
    writeFileSync(join(workspace, "one.json"), "y".repeat(100_000));
    const { steps } = await turn([read("one.json")]);
    expect(steps[0]?.text).toMatch(
      /\[truncated: line 1 is cut after \d+ of its 100000 characters, and read_file cannot show the rest of it\]$/,
    );
  });

  test("search cuts at whole lines and tells the model to narrow it", async () => {
    writeFileSync(join(workspace, "code.ts"), codeLines(1500).join("\n"));
    const { steps } = await turn(["<search>\n<pattern>compute</pattern>\n</search>"]);
    const lines = steps[0]!.text.split("\n");
    const notice = lines.pop();
    expect(steps[0]!.text.length).toBeLessThanOrEqual(BUDGET);
    expect(lines).toEqual(codeLines(lines.length).map((line, index) => `code.ts:${index + 1}:${line}`));
    expect(notice).toBe(
      `[truncated: ${1500 - lines.length} more lines not shown; narrow the search with a more precise pattern or a path]`,
    );
  });

  test("list_files cuts at whole names and tells the model to narrow it", async () => {
    const names = Array.from({ length: 300 }, (_, index) => `${String(index).padStart(4, "0")}-${"n".repeat(150)}`);
    for (const name of names) writeFileSync(join(workspace, name), "");
    const { steps } = await turn(["<list_files>\n</list_files>"]);
    const { text } = steps[0]!;
    const shown = text.split("\n").filter((line) => line.includes("-nnn"));
    expect(text.length).toBeLessThanOrEqual(BUDGET);
    expect(shown.length).toBeGreaterThan(100);
    expect(shown).toEqual(names.slice(0, shown.length));
    expect(text).toStartWith(`@. (folder, ${shown.length} entries, truncated)\n`);
    expect(text).toEndWith(
      `\n[truncated: ${300 - shown.length} more lines not shown; to narrow the search, list a subfolder or use search]`,
    );
  });

  test("a command keeps its start and a larger end within the budget, and names the file that holds the rest", async () => {
    writeFileSync(join(workspace, "log.txt"), `${codeLines(1000).join("\n")}\n`);
    const { steps } = await turn([run("cat log.txt; echo 'error: boom' >&2; exit 1")]);
    const { text, status } = steps[0]!;
    expect(status).toBe("error");
    expect(text.length).toBeLessThanOrEqual(BUDGET);
    expect(text.length).toBeGreaterThan(BUDGET - 200);
    expect(text).toStartWith("exit code 1\nstdout:\nconst value1 = ");
    expect(text).toEndWith(`${codeLines(1000).at(-1)}\nstderr:\nerror: boom`);
    const [, start = "", omitted, path = "", end = ""] =
      /stdout:\n([\s\S]*)\n\[truncated: (\d+) lines left out here; read_file and search \(they cut very long lines\) can open the whole stdout saved in (.+)\]\n([\s\S]*)\nstderr:/.exec(
        text,
      ) ?? [];
    expect(start.split("\n").length + end.split("\n").length + Number(omitted)).toBe(1000);
    expect(end.length).toBeGreaterThan(2.5 * start.length);
    expect(readFileSync(path, "utf8")).toBe(readFileSync(join(workspace, "log.txt"), "utf8"));
  });

  test("a command's two long streams share the budget, and one endless line keeps its start and its end", async () => {
    writeFileSync(join(workspace, "log.txt"), codeLines(1000).join("\n"));
    writeFileSync(join(workspace, "line.txt"), `START${"z".repeat(100_000)}END`);
    const { steps } = await turn([run("cat log.txt; cat line.txt >&2")]);
    const { text } = steps[0]!;
    expect(text.length).toBeLessThanOrEqual(BUDGET);
    expect(text.length).toBeGreaterThan(BUDGET - 400);
    const stderr = text.slice(text.indexOf("\nstderr:\n") + 9).split("\n");
    expect(stderr).toHaveLength(3);
    expect(stderr[0]).toStartWith("STARTzzz");
    expect(stderr[1]).toStartWith(
      "[truncated: 1 line left out or cut here; read_file and search (they cut very long lines) can open the whole stderr saved in /",
    );
    expect(stderr[2]).toEndWith("zzzEND");
  });

  test("what a script prints is cut, what read_file returns inside it is not", async () => {
    const lines = codeLines(2000);
    writeFileSync(join(workspace, "code.ts"), lines.join("\n"));
    const { steps } = await turn([
      script(`const text = await read_file({ path: "code.ts" }); console.log(text.length); return text;`),
      script(`return "w".repeat(100000);`),
      script(`console.log("w".repeat(100000)); throw new Error("boom");`),
    ]);
    const [printed, line, failed] = steps.map((step) => step.text);
    for (const text of [printed, line, failed]) expect(text!.length).toBeLessThanOrEqual(BUDGET);
    const shown = printed!.split("\n");
    expect(shown[0]).toBe(String(lines.join("\n").length));
    expect(shown.slice(1, -1)).toEqual(lines.slice(0, shown.length - 2));
    expect(shown.at(-1)).toBe(`[truncated: ${2000 - (shown.length - 2)} more lines not shown]`);
    expect(line).toMatch(/^w+\n\[truncated: line 1 is cut after \d+ of its 100000 characters\]$/);
    expect(failed).toEndWith("characters]\nrun_script: the script stopped on an error: boom");
  });

  test("a context too small for any useful result still ends every call", async () => {
    // [>]: The turn halts on its own request, so the tools run here with the budget alone.
    writeFileSync(join(workspace, "code.ts"), codeLines(50).join("\n"));
    const runner = workspaceToolRunner(
      () => [{ name: "ws", path: workspace }],
      { ripgrepCandidates: ripgrepCandidates(undefined, process.env.PATH) },
      (roots) => fileApplier(roots),
      () => ({ shell: "/bin/sh", timeoutMs: 10_000 }),
    );
    const calls: ToolCall[] = [
      { name: "read_file", args: { path: "code.ts" } },
      { name: "list_files", args: {} },
      { name: "search", args: { pattern: "compute" } },
      { name: "run_command", args: { command: "cat code.ts" } },
    ];
    for (const call of calls) {
      const result = await runner.run(call, {
        signal: new AbortController().signal,
        requestApproval: async () => ({ kind: "accept" }),
        requestAnswer: async () => ({ kind: "cancel" }),
        skills: [],
        skillRoots: [],
        sentSkillRoots: [],
        changes: undefined as never,
        resultBudget: 1,
      });
      expect(result.status).toBe("ok");
      expect(result.text).toContain("[truncated: ");
      expect(result.text.length).toBeLessThan(400);
    }
  });
});

describe("resultBudget", () => {
  test("is a fifth of the context at the model's ratio, exact in tenths, rounded down", () => {
    expect(resultBudget(32_768, 4)).toBe(26_214);
    expect(resultBudget(32_768, 2)).toBe(13_107);
    expect(resultBudget(262_144, 4)).toBe(209_715);
    expect(resultBudget(1000, 2.3)).toBe(460);
  });
});

describe("cutting a result", () => {
  test("leadingLines counts the line breaks between the lines", () => {
    expect(leadingLines(["ab", "cd", "e"], 5)).toBe(2);
    expect(leadingLines(["ab", "cd", "e"], 4)).toBe(1);
    expect(leadingLines(["ab", "cd", "e"], 7)).toBe(3);
    expect(leadingLines(["ab"], 1)).toBe(0);
    expect(leadingLines([], 0)).toBe(0);
  });

  test("firstLines keeps whole lines with their breaks, or the start of a first line that does not fit", () => {
    expect(firstLines("ab\r\ncd\n", 6)).toEqual({ text: "ab\r\ncd\n", lines: 2 });
    expect(firstLines("ab\ncd\n", 4)).toEqual({ text: "ab\n", lines: 1 });
    expect(firstLines("abcd\ne", 3)).toEqual({ text: "abc", lines: 1, partOf: 4 });
    expect(firstLines("", 3)).toEqual({ text: "", lines: 0 });
  });

  test("a line is never cut inside a surrogate pair", () => {
    expect([startOf("a😀b", 2), startOf("a😀b", 3), startOf("abc", 0)]).toEqual(["a", "a😀", ""]);
    expect([endOf("a😀b", 2), endOf("a😀b", 3), endOf("abc", 0)]).toEqual(["b", "😀b", ""]);
  });

  test("a lone low surrogate is a character like another: the cut stays where it is", () => {
    expect([startOf("\udc00abc", 0), startOf("a\udc00bc", 1)]).toEqual(["", "a"]);
    expect([endOf("abc\udc00", 0), endOf("ab\udc00c", 2)]).toEqual(["", "\udc00c"]);
  });

  test("fitResult gives the wording its room and always ends", () => {
    const render = (room: number) => {
      const shown = "x".repeat(Math.min(room, 50));
      return { result: { status: "ok" as const, text: `<<${shown}>>` }, shown: shown.length };
    };
    expect(fitResult(Number.POSITIVE_INFINITY, render).text).toHaveLength(54);
    expect(fitResult(20, render).text).toHaveLength(20);
    expect(fitResult(1, render).text).toBe("<<>>");
  });
});
