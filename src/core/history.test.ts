import { describe, expect, test } from "bun:test";
import type { ChatMessage } from "./client";
import {
  groupOwner,
  historyStart,
  INNER_STEP_CHARS,
  innerStepTrace,
  isAutomaticSummary,
  laterReads,
  NAME_ARGUMENT_CHARS,
  resultLineCount,
  SUMMARY_REQUEST,
  sentEntries,
  stepResultLines,
  summaryHistory,
  toHistory,
  toolGroup,
} from "./history";
import { estimateTokens, fillsContext } from "./limits";
import type { ChatEntry, ReplyStatus, ToolStepStatus } from "./protocol";
import { toolDefinitions } from "./toolCalls";
import { READ_TOOLS } from "./tools";

const user = (content: string): ChatEntry => ({ role: "user", content, mentions: [] });
const answer = (content: string): ChatEntry => ({ role: "assistant", reasoning: "Plan.", content, status: "done" });
const summary = (content: string, status: ReplyStatus = "done"): ChatEntry => ({
  role: "assistant",
  reasoning: "Thinking.",
  content,
  status,
  summary: true,
  ...(status === "halted" ? { haltReason: "contextFull" as const } : {}),
});
const step = (text: string, name = "read_file", status: ToolStepStatus = "ok"): ChatEntry => ({
  role: "tool",
  name,
  args: { path: "a.ts" },
  status,
  text,
});
/** A reply that ended without text: `status` failed, stopped, or halted (on a full context). */
const empty = (status: ReplyStatus): ChatEntry => ({
  role: "assistant",
  reasoning: "",
  content: "",
  status,
  ...(status === "halted" ? { haltReason: "contextFull" as const } : {}),
});
const undoneStep = (text: string, name: string): ChatEntry => ({ ...step(text, name), undone: true }) as ChatEntry;
/** `count` lines of about 100 characters each, no final line break. */
const lines = (count: number) => Array.from({ length: count }, (_, i) => `line ${i} ${"x".repeat(90)}`).join("\n");
const typed = (entry: ChatEntry & { role: "user" }) => entry.content;
const wrapped = (text: string, tool = "read_file", status = "ok") =>
  `<tool_result tool="${tool}" status="${status}">\n${text}\n</tool_result>`;

const SYSTEM = "You are an agent.";
const roomy = { system: SYSTEM, contextSize: 1_000_000, ratio: 4 };

/** A user message, then five calls whose results are 100 lines each (about 50,000 characters in all). */
const fiveBigSteps: ChatEntry[] = [
  user("go"),
  ...[0, 1, 2, 3, 4].flatMap((index) => [answer(`call ${index}`), step(lines(100))]),
];

/** True when `system` plus `messages` stays within the threshold of `contextSize`. */
const fits = (messages: { content: string }[], contextSize: number) =>
  !fillsContext(estimateTokens([{ content: SYSTEM }, ...messages], 4), contextSize);

describe("toHistory", () => {
  test("under the threshold, sends every entry as before: answers verbatim, results whole, no reasoning", () => {
    const entries: ChatEntry[] = [
      user("typed"),
      answer("<read_file>\n<path>a.ts</path>\n</read_file>"),
      step("one\ntwo"),
      answer(""),
      step("Your reply was empty.", "unknown", "malformed"),
      answer(""),
      answer("Done."),
    ];
    const history = toHistory(entries, () => "composed", roomy);
    expect(history).toEqual({
      leftOut: 0,
      messages: [
        { role: "user", content: "composed" },
        { role: "assistant", content: "<read_file>\n<path>a.ts</path>\n</read_file>" },
        { role: "user", content: wrapped("one\ntwo") },
        { role: "assistant", content: "" },
        { role: "user", content: wrapped("Your reply was empty.", "unknown", "error") },
        { role: "assistant", content: "Done." },
      ],
    });
  });

  test("over the threshold, with fewer results that may go than the block, leaves every one of them out", () => {
    // [>]: Threshold 11,000 tokens (44,000 characters): the whole history is about 50,000, one result out is enough,
    // and the block of 4 is capped at the 2 results that may go.
    const contextSize = 12_572;
    const { messages, leftOut } = toHistory(fiveBigSteps, typed, { system: SYSTEM, contextSize, ratio: 4 });
    expect(leftOut).toBe(2);
    expect(messages[2]).toEqual({ role: "user", content: wrapped("[result left out to save context: 100 lines]") });
    expect(messages[4]).toEqual({ role: "user", content: wrapped("[result left out to save context: 100 lines]") });
    expect(messages.slice(5)).toEqual(toHistory(fiveBigSteps, typed, roomy).messages.slice(5));
    expect(fits(messages, contextSize)).toBe(true);

    // [>]: Four steps, one that may go: one out is enough, and the cap leaves out that one only.
    const oneEligible = toHistory(fiveBigSteps.slice(0, 9), typed, { system: SYSTEM, contextSize: 9_143, ratio: 4 });
    expect(oneEligible.leftOut).toBe(1);
    expect(oneEligible.messages[2]?.content).toBe(wrapped("[result left out to save context: 100 lines]"));
    expect(oneEligible.messages[4]?.content).toBe(wrapped(lines(100)));
  });

  test("replaces as many of the oldest results as the request needs to fit", () => {
    // [>]: Threshold 8,000 tokens (32,000 characters): two results out bring it to about 30,000.
    const contextSize = 9_143;
    const { messages, leftOut } = toHistory(fiveBigSteps, typed, { system: SYSTEM, contextSize, ratio: 4 });
    expect(leftOut).toBe(2);
    expect(messages[2]?.content).toBe(wrapped("[result left out to save context: 100 lines]"));
    expect(messages[4]?.content).toBe(wrapped("[result left out to save context: 100 lines]"));
    expect(fits(messages, contextSize)).toBe(true);
  });

  test("never replaces the last 3 steps of the conversation: still too large, the history goes whole", () => {
    const { messages, leftOut } = toHistory(fiveBigSteps, typed, { system: SYSTEM, contextSize: 1_000, ratio: 4 });
    expect(leftOut).toBe(0);
    expect(messages).toEqual(toHistory(fiveBigSteps, typed, roomy).messages);
  });

  test("the last 3 steps count over the whole conversation, earlier turns included", () => {
    const entries: ChatEntry[] = [
      user("first"),
      answer("call"),
      step(lines(100)),
      answer("Done."),
      user("second"),
      ...[0, 1, 2].flatMap(() => [answer("call"), step(lines(100))]),
    ];
    // [>]: Four results of about 10,000 characters against 32,000: one out is enough, and only the first may go.
    const { messages, leftOut } = toHistory(entries, typed, { system: SYSTEM, contextSize: 9_143, ratio: 4 });
    expect(leftOut).toBe(1);
    expect(messages[2]?.content).toBe(wrapped("[result left out to save context: 100 lines]"));
    expect(messages.filter((message) => message.content.includes("left out"))).toHaveLength(1);
  });

  test("keeps a result no longer than its replacement line and replaces the next two oldest instead", () => {
    const entries: ChatEntry[] = [
      user("go"),
      answer("call"),
      step("ok"),
      answer("call"),
      step("a.ts: not found"),
      ...fiveBigSteps.slice(1),
    ];
    const { messages, leftOut } = toHistory(entries, typed, { system: SYSTEM, contextSize: 12_572, ratio: 4 });
    expect(leftOut).toBe(2);
    expect(messages[2]?.content).toBe(wrapped("ok"));
    expect(messages[4]?.content).toBe(wrapped("a.ts: not found"));
    expect(messages[6]?.content).toBe(wrapped("[result left out to save context: 100 lines]"));
    expect(messages[8]?.content).toBe(wrapped("[result left out to save context: 100 lines]"));
  });

  test("never replaces a load_skill step, ok or error, nor user messages and answers", () => {
    const body = lines(100);
    const entries: ChatEntry[] = [
      user(body),
      answer(body),
      step(body, "load_skill", "ok"),
      answer("call"),
      step(body, "load_skill", "error"),
      ...fiveBigSteps.slice(1),
    ];
    // [>]: About 90,000 characters against 75,000: the two results that may go are both needed.
    const { messages, leftOut } = toHistory(entries, typed, { system: SYSTEM, contextSize: 21_429, ratio: 4 });
    expect(leftOut).toBe(2);
    expect(messages[0]?.content).toBe(body);
    expect(messages[1]?.content).toBe(body);
    expect(messages[2]?.content).toBe(wrapped(body, "load_skill", "ok"));
    expect(messages[4]?.content).toBe(wrapped(body, "load_skill", "error"));
    expect(messages[6]?.content).toBe(wrapped("[result left out to save context: 100 lines]"));
    expect(messages[8]?.content).toBe(wrapped("[result left out to save context: 100 lines]"));
  });

  test("an undone write step's result ends with the line saying the user undid it; other steps get none", () => {
    const entries: ChatEntry[] = [
      user("edit"),
      answer("call"),
      undoneStep("edit_file: replaced the passage in a.ts.", "edit_file"),
      answer("call"),
      step("edit_file: replaced the passage in b.ts.", "edit_file"),
      answer("Done."),
    ];
    const { messages } = toHistory(entries, typed, roomy);
    expect(messages[2]?.content).toBe(
      '<tool_result tool="edit_file" status="ok">\nedit_file: replaced the passage in a.ts.\nThe user undid this change afterwards.\n</tool_result>',
    );
    expect(messages[4]?.content).toBe(wrapped("edit_file: replaced the passage in b.ts.", "edit_file"));
  });

  test("never replaces an ask_user step: the user's answer stays whole while the next oldest steps are left out", () => {
    const answered = `The user answered: ${lines(100)}`;
    const entries: ChatEntry[] = [user("go"), answer("call"), step(answered, "ask_user"), ...fiveBigSteps.slice(1)];
    // [>]: Six results of about 10,000 characters against 42,000: the answer stays, the next two oldest go.
    const { messages, leftOut } = toHistory(entries, typed, { system: SYSTEM, contextSize: 12_000, ratio: 4 });
    expect(leftOut).toBe(2);
    expect(messages[2]?.content).toBe(wrapped(answered, "ask_user"));
    expect(messages[4]?.content).toBe(wrapped("[result left out to save context: 100 lines]"));
    expect(messages[6]?.content).toBe(wrapped("[result left out to save context: 100 lines]"));
  });

  test("never replaces an undone step: it keeps its text while older eligible steps are left out", () => {
    const entries: ChatEntry[] = [
      user("go"),
      answer("call"),
      undoneStep(lines(100), "write_file"),
      ...fiveBigSteps.slice(1),
    ];
    // [>]: Six results of about 10,000 characters against 42,000: the undone one stays, the next two oldest go.
    const { messages, leftOut } = toHistory(entries, typed, { system: SYSTEM, contextSize: 12_000, ratio: 4 });
    expect(messages[2]?.content).toBe(wrapped(`${lines(100)}\nThe user undid this change afterwards.`, "write_file"));
    expect(messages[4]?.content).toBe(wrapped("[result left out to save context: 100 lines]"));
    expect(messages[6]?.content).toBe(wrapped("[result left out to save context: 100 lines]"));
    expect(messages[8]?.content).toBe(wrapped(lines(100)));
    expect(leftOut).toBe(2);
    expect(fits(messages, 12_000)).toBe(true);
  });

  test("the undone line is part of what is sent, so the estimate counts it", () => {
    const base: ChatEntry[] = [user("go"), answer("call"), step("x".repeat(400), "write_file"), answer("Done.")];
    const undone: ChatEntry[] = base.map((entry, index) =>
      index === 2 ? undoneStep("x".repeat(400), "write_file") : entry,
    );
    const length = (history: { messages: { content: string }[] }) =>
      history.messages.reduce((total, message) => total + message.content.length, 0);
    expect(length(toHistory(undone, typed, roomy)) - length(toHistory(base, typed, roomy))).toBe(
      "\nThe user undid this change afterwards.".length,
    );
  });

  test("replaces a malformed-call step of several lines like another, as an error of its tag", () => {
    const entries: ChatEntry[] = [
      user("go"),
      answer("<read_file>"),
      step(lines(100), "read_file", "malformed"),
      ...fiveBigSteps.slice(3),
    ];
    const { messages, leftOut } = toHistory(entries, typed, { system: SYSTEM, contextSize: 12_572, ratio: 4 });
    expect(leftOut).toBe(2);
    expect(messages[2]?.content).toBe(wrapped("[result left out to save context: 100 lines]", "read_file", "error"));
  });

  describe("leaves results out in blocks of 4", () => {
    /** A user message, then `count` calls whose results are 100 lines each (about 10,000 characters per result). */
    const bigSteps = (count: number): ChatEntry[] => [
      user("go"),
      ...Array.from({ length: count }, (_, index) => [answer(`call ${index}`), step(lines(100))]).flat(),
    ];
    const leftOutContent = wrapped("[result left out to save context: 100 lines]");

    // [>]: 15 steps, about 149,000 characters in all, each result left out saving about 9,800. At each size, the
    // smallest count of results left out that fits is the one named; 12 results may go.
    test.each([
      [41_000, 1, 4],
      [38_000, 2, 4],
      [35_000, 3, 4],
      [32_000, 4, 4],
      [30_000, 5, 8],
      [27_000, 6, 8],
      [24_000, 7, 8],
      [21_000, 8, 8],
      [18_000, 9, 12],
    ])(
      "context size %d: a smallest fitting count of %d leaves %d out, the oldest first",
      (contextSize, smallest, expected) => {
        const entries = bigSteps(15);
        const whole = toHistory(entries, typed, roomy).messages;
        const withOldestOut = (count: number) => {
          let replaced = 0;
          return whole.map((message, index) =>
            index > 0 && message.role === "user" && replaced++ < count
              ? { ...message, content: leftOutContent }
              : message,
          );
        };
        expect(fits(withOldestOut(smallest - 1), contextSize)).toBe(false);
        expect(fits(withOldestOut(smallest), contextSize)).toBe(true);
        const { messages, leftOut } = toHistory(entries, typed, { system: SYSTEM, contextSize, ratio: 4 });
        expect(leftOut).toBe(expected);
        const results = messages.filter((message, index) => index > 0 && message.role === "user");
        expect(results.slice(0, expected).every((message) => message.content === leftOutContent)).toBe(true);
        expect(results.slice(expected).every((message) => message.content === wrapped(lines(100)))).toBe(true);
        expect(fits(messages, contextSize)).toBe(true);
      },
    );

    test("the requests between two changes of the count each start with the whole previous request", () => {
      // [>]: About 73,500 characters fit at 21,000: 7 results whole, the last 3 and 4 eligible ones.
      const requests = Array.from({ length: 24 }, (_, index) =>
        toHistory(bigSteps(index + 1), typed, { system: SYSTEM, contextSize: 21_000, ratio: 4 }),
      );
      expect(requests.map((request) => request.leftOut)).toEqual([
        ...Array(7).fill(0),
        ...Array(4).fill(4),
        ...Array(4).fill(8),
        ...Array(4).fill(12),
        ...Array(4).fill(16),
        20,
      ]);
      for (let index = 1; index < requests.length; index++) {
        const previous = requests[index - 1]!;
        const request = requests[index]!;
        if (request.leftOut !== previous.leftOut) continue;
        expect(request.messages.slice(0, previous.messages.length)).toEqual(previous.messages);
      }
    });

    test("a lower ratio leaves more results out of the same entries, in whole blocks", () => {
      // [>]: About 73,500 characters fit at ratio 4 and about 58,800 at 3.2: 7 then 5 results whole, out of 11.
      const entries = bigSteps(11);
      expect(toHistory(entries, typed, { system: SYSTEM, contextSize: 21_000, ratio: 4 }).leftOut).toBe(4);
      const lower = toHistory(entries, typed, { system: SYSTEM, contextSize: 21_000, ratio: 3.2 });
      expect(lower.leftOut).toBe(8);
      expect(fillsContext(estimateTokens([{ content: SYSTEM }, ...lower.messages], 3.2), 21_000)).toBe(false);
    });
  });

  test("says 1 line for a result of one line", () => {
    const entries: ChatEntry[] = [user("go"), answer("call"), step("y".repeat(60_000)), ...fiveBigSteps.slice(1, 7)];
    const { messages } = toHistory(entries, typed, { system: SYSTEM, contextSize: 12_572, ratio: 4 });
    expect(messages[2]?.content).toBe(wrapped("[result left out to save context: 1 line]"));
  });
});

describe("history after a summary", () => {
  const before: ChatEntry[] = [user("first"), answer("call"), step("one\ntwo"), answer("Done.")];

  test("starts at the last summary that ended done with text: the summary and the next user message as one", () => {
    const entries: ChatEntry[] = [
      ...before,
      summary("Old summary."),
      user("second"),
      answer("Fine."),
      summary("The goal is x."),
      user("third"),
      answer("call"),
      step("three"),
    ];
    expect(historyStart(entries)).toBe(7);
    expect(toHistory(entries, typed, roomy)).toEqual({
      leftOut: 0,
      messages: [
        { role: "user", content: "Summary of the conversation so far:\n\nThe goal is x.\n\nthird" },
        { role: "assistant", content: "call" },
        { role: "user", content: wrapped("three") },
      ],
    });
  });

  test("a summary followed by no user message goes alone", () => {
    const entries: ChatEntry[] = [...before, summary("The goal is x.")];
    expect(toHistory(entries, typed, roomy).messages).toEqual([
      { role: "user", content: "Summary of the conversation so far:\n\nThe goal is x." },
    ]);
  });

  test("a failed, stopped, halted, or empty summary changes nothing and is never sent", () => {
    const whole = toHistory([...before, user("second")], typed, roomy);
    for (const skipped of [
      summary("partial", "failed"),
      summary("partial", "stopped"),
      summary("", "halted"),
      summary(" \n "),
    ]) {
      const entries = [...before, skipped, user("second")];
      expect(historyStart(entries)).toBe(0);
      expect(toHistory(entries, typed, roomy)).toEqual(whole);
    }
  });

  test("a failed summary as the first entry is not sent either", () => {
    expect(toHistory([summary("x", "failed"), user("go")], typed, roomy).messages).toEqual([
      { role: "user", content: "go" },
    ]);
  });

  test("a summary that failed after a done one is skipped, the done one still starts the history", () => {
    const entries: ChatEntry[] = [...before, summary("The goal is x."), summary("", "failed"), user("second")];
    expect(toHistory(entries, typed, roomy).messages).toEqual([
      { role: "user", content: "Summary of the conversation so far:\n\nThe goal is x.\n\nsecond" },
    ]);
  });

  test("leaves out and keeps the last 3 counting only the steps after the summary", () => {
    const entries: ChatEntry[] = [...fiveBigSteps, summary("S."), ...fiveBigSteps];
    const { messages, leftOut } = toHistory(entries, typed, { system: SYSTEM, contextSize: 12_572, ratio: 4 });
    expect(leftOut).toBe(2);
    expect(messages[2]?.content).toBe(wrapped("[result left out to save context: 100 lines]"));
    expect(messages[4]?.content).toBe(wrapped("[result left out to save context: 100 lines]"));
    expect(messages[6]?.content).toBe(wrapped(lines(100)));
  });
});

describe("undone steps a summary replaces", () => {
  const undoneLine = (tool: string, path: string) =>
    `The user undid this change, which the summary above may still describe: ${tool} ${path}`;
  const write = (path: string, tool = "write_file"): ChatEntry =>
    ({ ...step(`${tool}: wrote ${path}.`, tool), args: { path }, undone: true }) as ChatEntry;

  test("after a /compact summary: one line per undone step before it, after the summary's text", () => {
    const entries: ChatEntry[] = [
      user("change a"),
      answer("call"),
      write("a.txt"),
      answer("call"),
      step("read", "read_file"),
      answer("call"),
      write("./a.txt", "edit_file"),
      answer("Done."),
      summary("a.txt now says new."),
      user("next"),
    ];
    expect(toHistory(entries, typed, roomy).messages).toEqual([
      {
        role: "user",
        content: `Summary of the conversation so far:\n\na.txt now says new.\n\n${undoneLine("write_file", "a.txt")}\n${undoneLine("edit_file", "./a.txt")}\n\nnext`,
      },
    ]);
  });

  test("after an automatic summary: the lines come before the turn's quoted message", () => {
    const entries: ChatEntry[] = [
      user("go"),
      answer("call 0"),
      write("a.txt"),
      summary("The goal is x."),
      answer("call 1"),
    ];
    expect(toHistory(entries, typed, roomy).messages).toEqual([
      {
        role: "user",
        content: `Summary of the conversation so far:\n\nThe goal is x.\n\n${undoneLine("write_file", "a.txt")}\n\ngo`,
      },
      { role: "assistant", content: "call 1" },
    ]);
  });

  test("a step still sent keeps its own line only, and the summary gets none for it", () => {
    const entries: ChatEntry[] = [
      user("first"),
      answer("Ok."),
      summary("S."),
      user("go"),
      answer("call"),
      write("a.txt"),
    ];
    expect(toHistory(entries, typed, roomy).messages).toEqual([
      { role: "user", content: "Summary of the conversation so far:\n\nS.\n\ngo" },
      { role: "assistant", content: "call" },
      {
        role: "user",
        content: wrapped("write_file: wrote a.txt.\nThe user undid this change afterwards.", "write_file"),
      },
    ]);
  });

  test("the summary request after an earlier summary carries the lines too", () => {
    const entries: ChatEntry[] = [user("go"), answer("call"), write("a.txt"), summary("S."), user("next")];
    const { messages } = summaryHistory(entries, typed);
    expect(messages).toHaveLength(1);
    expect(messages[0]?.content).toStartWith(
      `Summary of the conversation so far:\n\nS.\n\n${undoneLine("write_file", "a.txt")}\n\nnext\n\n`,
    );
  });
});

describe("history after an automatic summary", () => {
  const composed = (entry: ChatEntry & { role: "user" }) => `${entry.content}\n\n@a.ts (file, 3 lines)`;
  /** A turn that compacted before its third request: the summary is followed by the turn's next reply. */
  const turn: ChatEntry[] = [
    user("first"),
    answer("Ok."),
    user("go"),
    answer("call 0"),
    step(lines(3)),
    summary("The goal is x."),
    answer("call 1"),
    step("small"),
  ];

  test("is told from a /compact summary by the reply that follows it", () => {
    expect(isAutomaticSummary(turn[5]!, turn[6])).toBe(true);
    expect(isAutomaticSummary(summary("S."), user("next"))).toBe(false);
    expect(isAutomaticSummary(summary("S."), undefined)).toBe(false);
    expect(isAutomaticSummary(summary("S."), summary("T."))).toBe(false);
    expect(isAutomaticSummary(answer("A."), answer("B."))).toBe(false);
  });

  test("quotes the turn's message as composed when sent after the summary, then the entries after it", () => {
    expect(toHistory(turn, composed, roomy).messages).toEqual([
      { role: "user", content: "Summary of the conversation so far:\n\nThe goal is x.\n\ngo\n\n@a.ts (file, 3 lines)" },
      { role: "assistant", content: "call 1" },
      { role: "user", content: wrapped("small") },
    ]);
  });

  test("a second automatic summary of the same turn quotes the same message", () => {
    const again: ChatEntry[] = [...turn, summary("Still x."), answer("call 2")];
    expect(toHistory(again, typed, roomy).messages).toEqual([
      { role: "user", content: "Summary of the conversation so far:\n\nStill x.\n\ngo" },
      { role: "assistant", content: "call 2" },
    ]);
  });

  test("the entries sent hold the quoted message, then the entries from the summary on", () => {
    expect(sentEntries(turn)).toEqual([turn[2]!, ...turn.slice(5)]);
    const manual: ChatEntry[] = [user("first"), answer("Ok."), summary("S."), user("next")];
    expect(sentEntries(manual)).toEqual(manual.slice(2));
  });

  test("an empty conversation sends no entry", () => {
    expect(sentEntries([])).toEqual([]);
  });
});

const scriptCall = "<run_script>\n<code>\nconsole.log(1);\n</code>\n</run_script>";
const stoppedCall: ChatEntry = { role: "assistant", reasoning: "", content: scriptCall, status: "stopped" };
/** A step a script's call made, its result text never sent. */
const inner = (
  name: string,
  { text = "inner result", status = "ok", undone, ...args }: Record<string, string | true | undefined> = {},
): ChatEntry =>
  ({
    role: "tool",
    name,
    args,
    status,
    text,
    fromScript: true,
    ...(undone ? { undone: true } : {}),
  }) as ChatEntry;

/** A turn whose reply ran a script: two calls the script made, then the script's own step, then the answer. */
const scriptTurn: ChatEntry[] = [
  user("go"),
  answer("<run_script>\n<code>\nconsole.log(await read_file({ path: 'a.ts' }));\n</code>\n</run_script>"),
  { ...step(lines(50)), fromScript: true } as ChatEntry,
  { ...step(lines(50), "edit_file"), fromScript: true } as ChatEntry,
  step("printed", "run_script"),
  answer("Done."),
];

describe("steps a script made", () => {
  test("toHistory sends the script's step only, never the steps it made", () => {
    const history = toHistory(scriptTurn, typed, roomy);
    expect(history).toEqual({
      leftOut: 0,
      messages: [
        { role: "user", content: "go" },
        { role: "assistant", content: (scriptTurn[1] as ChatEntry & { role: "assistant" }).content },
        { role: "user", content: wrapped("printed", "run_script") },
        { role: "assistant", content: "Done." },
      ],
    });
  });

  test("summaryHistory leaves them out too", () => {
    const { messages } = summaryHistory(scriptTurn, typed);
    expect(messages.map((message) => message.content).join("\n")).not.toContain("line 0");
    expect(messages[2]).toEqual({ role: "user", content: wrapped("printed", "run_script") });
  });

  test("a finished script's result says, inside its wrapper, which of its writes the user undid, in order", () => {
    const entries: ChatEntry[] = [
      user("go"),
      answer(scriptCall),
      inner("edit_file", { path: "src/a.ts", undone: true }),
      inner("read_file", { path: "src/b.ts" }),
      inner("write_file", { path: "./src/c.ts", undone: true }),
      step("printed", "run_script"),
      answer("Done."),
    ];
    const sent = toHistory(entries, typed, roomy).messages[2]!.content;
    expect(sent).toBe(
      wrapped(
        [
          "printed",
          "The user undid this change afterwards: edit_file src/a.ts",
          "The user undid this change afterwards: write_file ./src/c.ts",
        ].join("\n"),
        "run_script",
      ),
    );
  });

  test("a script stopped before its own step goes back as one error result naming the calls it completed", () => {
    const entries: ChatEntry[] = [
      user("go"),
      stoppedCall,
      inner("read_file", { path: "src/a.ts" }),
      inner("edit_file", { path: "src/a.ts", undone: true }),
      inner("run_command", { command: "bun test\n--watch", status: "error" }),
      user("next"),
    ];
    const history = toHistory(entries, typed, roomy);
    expect(history.messages).toEqual([
      { role: "user", content: "go" },
      { role: "assistant", content: scriptCall },
      {
        role: "user",
        content: [
          wrapped(
            [
              "run_script: the script was stopped before it finished, after these tool calls:",
              "read_file src/a.ts: ok",
              "edit_file src/a.ts: ok",
              "run_command bun test: error",
              "The user undid this change afterwards: edit_file src/a.ts",
            ].join("\n"),
            "run_script",
            "error",
          ),
          "next",
        ].join("\n\n"),
      },
    ]);
    expect(history.messages.map((message) => message.content).join("\n")).not.toContain("inner result");
  });

  test("a script stopped before any of its calls completed still goes back with its error result", () => {
    const call = { name: "run_script", args: { code: "console.log(1);" }, start: 0, end: scriptCall.length };
    const entries: ChatEntry[] = [user("go"), { ...stoppedCall, call } as ChatEntry, user("Continue.")];
    const history = toHistory(entries, typed, roomy);
    expect(history.messages).toEqual([
      { role: "user", content: "go" },
      { role: "assistant", content: scriptCall },
      {
        role: "user",
        content: [
          wrapped(
            "run_script: the script was stopped before it finished, before any of its tool calls completed.",
            "run_script",
            "error",
          ),
          "Continue.",
        ].join("\n\n"),
      },
    ]);
  });

  test("a stopped direct call, and a script still running, get no result the history writes", () => {
    const readCall = { name: "read_file", args: { path: "a.ts" }, start: 0, end: scriptCall.length };
    const scriptRunning = { name: "run_script", args: { code: "console.log(1);" }, start: 0, end: scriptCall.length };
    const stoppedRead = { ...stoppedCall, call: readCall } as ChatEntry;
    const running = { ...stoppedCall, status: "streaming", call: scriptRunning } as ChatEntry;
    for (const reply of [stoppedRead, running]) {
      expect(toHistory([user("go"), reply], typed, roomy).messages).toEqual([
        { role: "user", content: "go" },
        { role: "assistant", content: scriptCall },
      ]);
    }
  });

  test("a group is one step for the context budget: kept among the recent steps, left out as one, never with an undone write", () => {
    const big = lines(100);
    const group = (undone: boolean): ChatEntry[] => [
      answer(scriptCall),
      inner("read_file", { path: "a.ts", text: big }),
      inner("edit_file", { path: "a.ts", ...(undone ? { undone: true as const } : {}) }),
      step(big, "run_script"),
    ];
    const entries: ChatEntry[] = [
      user("go"),
      ...group(false),
      ...group(true),
      ...[0, 1, 2].flatMap((index) => [answer(`call ${index}`), step("short")]),
      answer("Done."),
    ];
    const tight = { system: SYSTEM, contextSize: 4000, ratio: 4 };
    const history = toHistory(entries, typed, tight);
    expect(history.leftOut).toBe(1);
    const results = history.messages.filter((message) => message.content.includes('tool="run_script"'));
    expect(results[0]!.content).toBe(wrapped("[result left out to save context: 100 lines]", "run_script"));
    expect(results[1]!.content).toContain("The user undid this change afterwards: edit_file a.ts");
    expect(results[1]!.content).toContain(big);
  });

  test("after a summary, an undone write of a script before it gets the summary's line, named the same way", () => {
    const entries: ChatEntry[] = [
      user("go"),
      answer(scriptCall),
      inner("edit_file", { path: "./src/a.ts", undone: true }),
      step("printed", "run_script"),
      answer("Done."),
      summary("We renamed a function."),
      user("next"),
    ];
    const first = toHistory(entries, typed, roomy).messages[0]!.content;
    expect(first).toContain(
      "The user undid this change, which the summary above may still describe: edit_file ./src/a.ts",
    );
    expect(first).not.toContain("printed");
  });
});

describe("toolGroup and groupOwner", () => {
  const entries: ChatEntry[] = [
    user("go"),
    answer(scriptCall),
    inner("read_file", { path: "a.ts" }),
    inner("edit_file", { path: "a.ts" }),
    step("printed", "run_script"),
    answer("call"),
    step("one"),
    step("orphan"),
    stoppedCall,
    inner("read_file", { path: "b.ts" }),
    user("next"),
  ];

  test("a reply owns the steps its script made, then its own step, each once", () => {
    const group = (reply: number) => toolGroup(entries, reply) as unknown;
    expect(group(1)).toEqual({ inner: [entries[2], entries[3]], result: entries[4], end: 5 });
    expect(group(5)).toEqual({ inner: [], result: entries[6], end: 7 });
    expect(group(8)).toEqual({ inner: [entries[9]], result: undefined, end: 10 });
  });

  test("names the reply that owns a step, and none for a step no reply owns", () => {
    expect([2, 3, 4, 6, 7, 9].map((index) => groupOwner(entries, index))).toEqual([1, 1, 1, 5, undefined, 8]);
  });

  test("a reply that ran several reads owns each of them", () => {
    const run = readRun(3);
    const grouped = [user("go"), ...run, answer("Done.")];
    expect(laterReads(grouped, 1)).toEqual(run.slice(2) as never);
    expect([2, 3, 4].map((index) => groupOwner(grouped, index))).toEqual([1, 1, 1]);
    expect(laterReads(entries, 5)).toEqual([]);
  });
});

/** A reply that ran `count` reads, then their steps, each result `text`. */
function readRun(count: number, text = lines(100)): ChatEntry[] {
  const block = "<read_file>\n<path>a.ts</path>\n</read_file>";
  const content = Array.from({ length: count }, () => block).join("\n");
  const call = { name: "read_file", args: { path: "a.ts" }, start: 0, end: content.length };
  const reply = { role: "assistant" as const, reasoning: "", content, status: "done" as const, call };
  return [reply, ...Array.from({ length: count }, () => step(text))];
}

describe("the history of a run of reads", () => {
  test("keeps every result of the latest reply whole, past the kept recent steps, and leaves older ones out", () => {
    const entries = [...fiveBigSteps, ...readRun(5)];
    const contextSize = 18_000;
    const history = toHistory(entries, typed, { system: SYSTEM, contextSize, ratio: 4 });
    expect(history.leftOut).toBeGreaterThan(0);
    expect(fits(history.messages, contextSize)).toBe(true);
    expect(history.messages.at(-1)!.content).toBe(Array.from({ length: 5 }, () => wrapped(lines(100))).join("\n\n"));
  });

  test("goes whole, with nothing left out, when the latest reply's reads alone fill the context", () => {
    const history = toHistory([user("go"), ...readRun(5)], typed, { system: SYSTEM, contextSize: 8000, ratio: 4 });
    expect(history.leftOut).toBe(0);
  });

  test("alternates the roles, for a native provider and the summary request too", () => {
    const entries = [user("go"), ...readRun(3), answer("Done."), user("next"), ...readRun(2)];
    const roles = (messages: { role: string }[]) => messages.map((message) => message.role);
    const alternate = ["user", "assistant", "user", "assistant", "user", "assistant", "user"];
    expect(roles(toHistory(entries, typed, roomy).messages)).toEqual(alternate);
    expect(roles(toHistory(entries, typed, { ...roomy, tools: toolDefinitions(READ_TOOLS) }).messages)).toEqual(
      alternate,
    );
    expect(roles(summaryHistory(entries, typed).messages)).toEqual(alternate);
  });
});

describe("summaryHistory", () => {
  test("leaves out every eligible result, the last 3 included, keeps load_skill and short results, and asks last", () => {
    const entries: ChatEntry[] = [
      user("go"),
      answer("call"),
      step(lines(2), "load_skill"),
      answer("call"),
      step("ok"),
      answer("call"),
      step(lines(3)),
      answer("Done."),
    ];
    const { messages, leftOut } = summaryHistory(entries, typed);
    expect(leftOut).toBe(1);
    expect(messages.slice(0, -1)).toEqual([
      { role: "user", content: "go" },
      { role: "assistant", content: "call" },
      { role: "user", content: wrapped(lines(2), "load_skill") },
      { role: "assistant", content: "call" },
      { role: "user", content: wrapped("ok") },
      { role: "assistant", content: "call" },
      { role: "user", content: wrapped("[result left out to save context: 3 lines]") },
      { role: "assistant", content: "Done." },
    ]);
    const last = messages.at(-1);
    expect(last?.role).toBe("user");
    for (const kept of ["goal", "decisions", "files", "remains to do"]) expect(last?.content).toContain(kept);
  });

  test("keeps an undone step whole, with its undone line", () => {
    const entries: ChatEntry[] = [user("go"), answer("call"), undoneStep(lines(3), "write_file")];
    const { messages, leftOut } = summaryHistory(entries, typed);
    expect(leftOut).toBe(0);
    expect(messages[2]?.content).toStartWith(
      wrapped(`${lines(3)}\nThe user undid this change afterwards.`, "write_file"),
    );
  });

  test("joins the request for a summary to a history that ends with a user message", () => {
    const { messages } = summaryHistory([user("go"), answer("call"), step(lines(3))], typed);
    expect(messages).toHaveLength(3);
    expect(messages[2]?.content.startsWith(`${wrapped("[result left out to save context: 3 lines]")}\n\n`)).toBe(true);
  });

  test("starts at the last done summary, like the history of a request", () => {
    const { messages } = summaryHistory([...fiveBigSteps, summary("S."), user("next"), answer("Ok.")], typed);
    expect(messages.slice(0, 2)).toEqual([
      { role: "user", content: "Summary of the conversation so far:\n\nS.\n\nnext" },
      { role: "assistant", content: "Ok." },
    ]);
    expect(messages).toHaveLength(3);
  });
});

describe("user messages in a row", () => {
  const afterStep = wrapped("r");
  const joined: ChatMessage[] = [
    { role: "user", content: "go" },
    { role: "assistant", content: "call" },
    { role: "user", content: `${afterStep}\n\nnext` },
  ];
  /** True when no two messages in a row have the role `user`. */
  const alternates = (messages: { role: string }[]) =>
    messages.every((message, index) => index === 0 || message.role !== "user" || messages[index - 1]?.role !== "user");

  test("a user message after a tool step joins the result after a blank line", () => {
    const { messages } = toHistory([user("go"), answer("call"), step("r"), user("next")], typed, roomy);
    expect(messages).toEqual(joined);
  });

  test("a user message after a reply left out joins the user message or tool result before it", () => {
    expect(toHistory([user("A"), empty("stopped"), user("B")], typed, roomy).messages).toEqual([
      { role: "user", content: "A\n\nB" },
    ]);
    const afterFailed = [user("go"), answer("call"), step("r"), empty("failed"), user("next")];
    expect(toHistory(afterFailed, typed, roomy).messages).toEqual(joined);
  });

  test("a left-out result replaces only the result inside its wrapper, never the user text joined to it", () => {
    const entries: ChatEntry[] = [user("go"), answer("call"), step(lines(100)), user("next"), ...fiveBigSteps.slice(1)];
    // [>]: Threshold 13,125 tokens (52,500 characters): about 60,000 in all, one result out is enough, and the block
    // of 4 is capped at the 3 results that may go.
    const { messages, leftOut } = toHistory(entries, typed, { system: SYSTEM, contextSize: 15_000, ratio: 4 });
    expect(leftOut).toBe(3);
    expect(messages[2]).toEqual({
      role: "user",
      content: `${wrapped("[result left out to save context: 100 lines]")}\n\nnext`,
    });
    expect(messages[4]?.content).toBe(wrapped("[result left out to save context: 100 lines]"));
    expect(messages[6]?.content).toBe(wrapped("[result left out to save context: 100 lines]"));
    expect(messages[8]?.content).toBe(wrapped(lines(100)));
    expect(fits(messages, 15_000)).toBe(true);
  });

  test("the estimate counts the blank line of a join", () => {
    const entries: ChatEntry[] = [
      user("go"),
      answer("call"),
      step(lines(100)),
      user("next"),
      ...[0, 1, 2].flatMap(() => [answer("call"), step("ok")]),
      answer("Done."),
    ];
    // [>]: 10,171 characters without the join's 2 (2,543 tokens), 10,173 with them (2,544); the threshold of 2,907 is
    // 2,543 tokens, so the request fits only when the join is not counted.
    const { messages, leftOut } = toHistory(entries, typed, { system: SYSTEM, contextSize: 2_907, ratio: 4 });
    expect(leftOut).toBe(1);
    expect(messages[2]?.content).toBe(`${wrapped("[result left out to save context: 100 lines]")}\n\nnext`);
  });

  test("summaryHistory joins the user message and the request for a summary to the left-out result", () => {
    const { messages, leftOut } = summaryHistory([user("go"), answer("call"), step(lines(3)), user("next")], typed);
    expect(leftOut).toBe(1);
    expect(messages).toEqual([
      { role: "user", content: "go" },
      { role: "assistant", content: "call" },
      {
        role: "user",
        content: `${wrapped("[result left out to save context: 3 lines]")}\n\nnext\n\n${SUMMARY_REQUEST}`,
      },
    ]);
  });

  const halted = (reason: "stepLimit" | "malformedCalls"): ChatEntry[] => [
    user("go"),
    answer("call"),
    step("r", "read_file", reason === "stepLimit" ? "ok" : "malformed"),
    user("next"),
  ];
  const shapes: [string, ChatEntry[]][] = [
    ["after a stepLimit halt", halted("stepLimit")],
    ["after a malformedCalls halt", halted("malformedCalls")],
    ["after an empty failed reply", [user("go"), empty("failed"), user("next")]],
    [
      "after a failed automatic summary that followed a tool step",
      [user("go"), answer("call"), step("r"), summary("", "failed"), user("next")],
    ],
    [
      "after a /compact summary and a turn that ended on a tool step",
      [...fiveBigSteps, summary("S."), user("then"), answer("call"), step("r"), user("next")],
    ],
  ];
  for (const [name, entries] of shapes) {
    test(`no two user messages in a row ${name}`, () => {
      expect(alternates(toHistory(entries, typed, roomy).messages)).toBe(true);
      expect(alternates(summaryHistory(entries, typed).messages)).toBe(true);
    });
  }
});

describe("resultLineCount", () => {
  test("counts the lines a step row shows: a trailing line break dropped, 0 for an empty text", () => {
    expect(resultLineCount("")).toBe(0);
    expect(resultLineCount("one")).toBe(1);
    expect(resultLineCount("one\n")).toBe(1);
    expect(resultLineCount("one\ntwo")).toBe(2);
    expect(resultLineCount("one\n\n")).toBe(2);
  });
});

describe("innerStepTrace", () => {
  type ToolStep = ChatEntry & { role: "tool" };
  const inner = (args: Record<string, string>, text: string, name = "read_file"): ToolStep => ({
    role: "tool",
    name,
    args,
    status: "ok",
    text,
    fromScript: true,
  });
  /** A path of about 800 characters: four folders of 199, then `file`. */
  const deepPath = (file: string) =>
    [..."abcd"]
      .map((letter) => letter.repeat(199))
      .concat(file)
      .join("/");
  /** Characters the bound covers: the result and the arguments that are not a name. */
  const names = ["path", "pattern", "start_line", "end_line", "command", "cwd"];
  const stored = (step: ToolStep) =>
    Object.entries(step.args).reduce(
      (sum, [name, value]) => sum + (names.includes(name) ? 0 : value.length),
      step.text.length,
    );

  test("keeps a step that fits the bound as it is", () => {
    const small = inner({ path: "a.ts" }, "x".repeat(INNER_STEP_CHARS - 4));
    expect(innerStepTrace(small)).toBe(small);
  });

  test("cuts a large result to its start and a line stating its whole size, the arguments whole", () => {
    const text = lines(5000);
    const trace = innerStepTrace(inner({ path: "big.txt" }, text));
    expect(trace.args).toEqual({ path: "big.txt" });
    expect(trace.text.endsWith(`\n[cut to save memory: 5000 lines, ${text.length} characters in all]`)).toBe(true);
    expect(text.startsWith(trace.text.slice(0, trace.text.lastIndexOf("\n")))).toBe(true);
    expect(stored(trace)).toBeLessThanOrEqual(INNER_STEP_CHARS);
    // [>]: The row counts the lines the result had, not those of the excerpt.
    expect(stepResultLines(trace)).toBe(5000);
    expect(resultLineCount(trace.text)).toBeLessThan(40);
  });

  test("cuts a large argument, keeping the path whole and the other fields of the step", () => {
    const content = "y".repeat(100_000);
    const write = {
      ...inner({ path: "out.txt", content }, "Created out.txt.", "write_file"),
      lines: { added: 1, removed: 0 },
    };
    const trace = innerStepTrace(write);
    expect(trace).toMatchObject({
      name: "write_file",
      status: "ok",
      text: "Created out.txt.",
      lines: { added: 1, removed: 0 },
    });
    expect(trace.args.path).toBe("out.txt");
    expect(trace.args.content!.endsWith("\n[cut to save memory: 1 line, 100000 characters in all]")).toBe(true);
    expect(stored(trace)).toBeLessThanOrEqual(INNER_STEP_CHARS);
  });

  test("shares the bound among large file texts and a large result, and bounding twice changes nothing", () => {
    const edit = inner({ path: "a.ts", old: "x".repeat(50_000), new: "y".repeat(50_000) }, lines(3000), "edit_file");
    const trace = innerStepTrace(edit);
    for (const value of [trace.args.old!, trace.args.new!, trace.text]) {
      expect(value.length).toBeGreaterThan(INNER_STEP_CHARS / 4);
    }
    expect(stored(trace)).toBeLessThanOrEqual(INNER_STEP_CHARS);
    expect(innerStepTrace(trace)).toBe(trace);
  });

  test("keeps every name under its cap whole, the bound shared among the other values", () => {
    const path = deepPath("a.ts");
    const edit = inner({ path, old: "x".repeat(50_000), new: "y".repeat(50_000) }, "Edited.", "edit_file");
    const trace = innerStepTrace(edit);
    expect(trace.args.path).toBe(path);
    expect(trace.args.old!.endsWith("\n[cut to save memory: 1 line, 50000 characters in all]")).toBe(true);
    expect(stored(trace)).toBeLessThanOrEqual(INNER_STEP_CHARS);
    expect(innerStepTrace(trace)).toBe(trace);

    const command = `cat > out.txt <<'EOF'\n${"z".repeat(NAME_ARGUMENT_CHARS - 30)}\nEOF`;
    const run = innerStepTrace(inner({ command, cwd: "c".repeat(3000) }, lines(3000), "run_command"));
    expect(run.args).toEqual({ command, cwd: "c".repeat(3000) });
    expect(run.text.endsWith(`\n[cut to save memory: 3000 lines, ${lines(3000).length} characters in all]`)).toBe(true);
    expect(innerStepTrace(run)).toBe(run);

    const search = { pattern: "p".repeat(NAME_ARGUMENT_CHARS), path };
    expect(innerStepTrace(inner(search, "no match", "search")).args).toEqual(search);
    const range = { path, start_line: "1".repeat(3000), end_line: "2".repeat(3000) };
    expect(innerStepTrace(inner(range, lines(5000))).args).toEqual(range);
  });

  test("cuts a name past its cap with the same line, so a trace has a fixed bound", () => {
    const huge = (letter: string) => `${letter.repeat(100_000)}\n${letter.repeat(100)}`;
    const names = { path: huge("a"), pattern: huge("p"), command: huge("c"), cwd: huge("d") };
    const step = inner({ ...names, start_line: huge("1"), end_line: huge("2"), content: huge("x") }, lines(5000));
    const trace = innerStepTrace(step);
    for (const [name, value] of Object.entries(trace.args)) {
      expect(value.endsWith("\n[cut to save memory: 2 lines, 100101 characters in all]")).toBe(true);
      if (name !== "content") expect(value.length).toBeLessThanOrEqual(NAME_ARGUMENT_CHARS);
      expect(step.args[name]!.startsWith(value.slice(0, value.lastIndexOf("\n")))).toBe(true);
    }
    const values = Object.values(trace.args).reduce((sum, value) => sum + value.length, trace.text.length);
    expect(values).toBeLessThanOrEqual(6 * NAME_ARGUMENT_CHARS + INNER_STEP_CHARS);
    expect(6 * NAME_ARGUMENT_CHARS + INNER_STEP_CHARS).toBe(26_576);
    expect(innerStepTrace(trace)).toBe(trace);
  });

  test("a direct step's result that ends like a cut line counts its own lines", () => {
    const text = "a\n[cut to save memory: 900 lines, 9 characters in all]";
    expect(stepResultLines({ ...inner({ path: "a" }, text), fromScript: undefined })).toBe(2);
  });

  test("the history of a stopped script names each call on one line, a deep path whole, and an undo names it too", () => {
    const path = deepPath("out.txt");
    // [>]: A cut command and a cut bogus path: each line names the start kept, never the cut line after it.
    const command = innerStepTrace(inner({ command: "z".repeat(100_000) }, "exit code 1", "run_command"));
    const read = innerStepTrace({ ...inner({ path: "q".repeat(100_000) }, "read_file: not found."), status: "error" });
    const kept = (value: string) => value.slice(0, value.indexOf("\n"));
    expect(kept(command.args.command!)).toMatch(/^z{4000,}$/);
    expect(kept(read.args.path!)).toMatch(/^q{4000,}$/);
    const write: ToolStep = {
      ...innerStepTrace(inner({ path, content: "y".repeat(100_000) }, `Created ${path}.`, "write_file")),
      undone: true,
    };
    const entries: ChatEntry[] = [
      user("go"),
      {
        role: "assistant",
        reasoning: "",
        content: "<run_script>",
        status: "stopped",
        call: { name: "run_script", args: {}, start: 0, end: 12 },
      },
      write,
      command,
      read,
    ];
    expect(toHistory(entries, typed, roomy).messages.at(-1)).toEqual({
      role: "user",
      content: wrapped(
        [
          "run_script: the script was stopped before it finished, after these tool calls:",
          `write_file ${path}: ok`,
          `run_command ${kept(command.args.command!)}: ok`,
          `read_file ${kept(read.args.path!)}: error`,
          `The user undid this change afterwards: write_file ${path}`,
        ].join("\n"),
        "run_script",
        "error",
      ),
    });
  });
});

describe("native tool calls (ADR 0009)", () => {
  const definitions = toolDefinitions(READ_TOOLS);
  const native = { ...roomy, tools: definitions };
  const args = '{"path":"a.ts"}';
  /** A reply to a native request: `content`, then its call `id`, read as `read_file` of a.ts unless `read` is false. */
  const called = (
    id: string,
    { content = "", status = "done", read = true, name = "read_file", raw = args } = {},
  ): ChatEntry => ({
    role: "assistant",
    reasoning: "",
    content,
    status: status as ReplyStatus,
    toolCall: { id, name, arguments: raw },
    ...(read ? { call: { name, args: { path: "a.ts" }, start: content.length, end: content.length } } : {}),
  });
  const pair = (id: string, content = ""): ChatMessage => ({
    role: "assistant",
    content,
    toolCall: { id, name: "read_file", arguments: args },
  });

  test("a native request sends a call with its reply, and its step as a tool message naming the call", () => {
    const entries = [user("go"), called("c1", { content: "Reading." }), step("text of a"), answer("Done.")];
    expect(toHistory(entries, typed, native).messages).toEqual([
      { role: "user", content: "go" },
      pair("c1", "Reading."),
      { role: "tool", content: "text of a", toolCallId: "c1" },
      { role: "assistant", content: "Done." },
    ]);
  });

  test("a failed or malformed step goes with Error: before it, and an undone one with its line", () => {
    const failed = toHistory([user("go"), called("c1"), step("not found", "read_file", "error")], typed, native);
    expect(failed.messages.at(-1)).toEqual({ role: "tool", content: "Error: not found", toolCallId: "c1" });
    const undone = toHistory([user("go"), called("c1"), undoneStep("wrote a.ts", "write_file")], typed, native);
    expect(undone.messages.at(-1)!.content).toBe("wrote a.ts\nThe user undid this change afterwards.");
  });

  test("a repeated id is renamed alike on the call and its result", () => {
    const entries = [user("a"), called("x"), step("one"), answer("A."), user("b"), called("x"), step("two")];
    const messages = toHistory(entries, typed, native).messages;
    expect(messages.filter((message) => message.role === "tool")).toEqual([
      { role: "tool", content: "one", toolCallId: "x" },
      { role: "tool", content: "two", toolCallId: "x_2" },
    ]);
    expect(messages[5]).toEqual(pair("x_2"));
  });

  test("a call with no step after it gets a result saying none was recorded, never stored", () => {
    const entries = [user("go"), called("c1", { status: "stopped" }), user("go on")];
    expect(toHistory(entries, typed, native).messages).toEqual([
      { role: "user", content: "go" },
      pair("c1"),
      {
        role: "tool",
        content:
          "Error: read_file: no result was recorded for this call, which may have run all the same. Check the current state before you repeat it.",
        toolCallId: "c1",
      },
      { role: "user", content: "go on" },
    ]);
    expect(entries).toHaveLength(3);
  });

  test("a script stopped before its own step gets the stopped script's result, its calls listed", () => {
    const script = called("s1", { name: "run_script", raw: '{"code":"x"}', read: false, status: "stopped" });
    const entries = [user("go"), script, inner("read_file", { path: "a.ts" })];
    const last = toHistory(entries, typed, native).messages.at(-1)!;
    expect(last).toEqual({
      role: "tool",
      content:
        "Error: run_script: the script was stopped before it finished, after these tool calls:\nread_file a.ts: ok",
      toolCallId: "s1",
    });
  });

  test("a script's group goes as one tool message, its inner steps never sent", () => {
    const script = called("s1", { name: "run_script", raw: '{"code":"x"}', read: false });
    const entries = [
      user("go"),
      script,
      inner("edit_file", { path: "a.ts", undone: true }),
      step("printed", "run_script"),
      answer("Done."),
    ];
    const messages = toHistory(entries, typed, native).messages;
    expect(messages[2]).toEqual({
      role: "tool",
      content: "printed\nThe user undid this change afterwards: edit_file a.ts",
      toolCallId: "s1",
    });
    expect(messages).toHaveLength(4);
  });

  test("arguments that are no JSON object go as {}", () => {
    const entries = [user("go"), called("c1", { raw: '{"path":', read: false }), step("bad", "read_file", "malformed")];
    expect(toHistory(entries, typed, native).messages[1]).toEqual({
      role: "assistant",
      content: "",
      toolCall: { id: "c1", name: "read_file", arguments: "{}" },
    });
  });

  test("a call whose name the API would refuse goes as its content alone, its step as a user message", () => {
    for (const name of ["", "read file", "x".repeat(65)]) {
      const reply = called("c1", { name, content: "Hm.", raw: "{}", read: false });
      const entries = [user("go"), reply, step("no tool", "unknown", "malformed")];
      expect(toHistory(entries, typed, native).messages.slice(1)).toEqual([
        { role: "assistant", content: "Hm." },
        { role: "user", content: wrapped("no tool", "unknown", "error") },
      ]);
    }
  });

  test("a body request writes a call that names no tool inside an unknown tag", () => {
    const nameless = called("c1", { name: "", raw: "{}", read: false });
    const entries = [user("go"), nameless, step("no tool", "unknown", "malformed")];
    expect(toHistory(entries, typed, roomy).messages[1]).toEqual({
      role: "assistant",
      content: "<unknown>\n{}\n</unknown>",
    });
  });

  test("a body request sends a native call as a body call block and its step as a tool result", () => {
    const entries = [user("go"), called("c1", { content: "Reading." }), step("text of a"), answer("Done.")];
    expect(toHistory(entries, typed, roomy).messages).toEqual([
      { role: "user", content: "go" },
      { role: "assistant", content: "Reading.\n\n<read_file>\n<path>a.ts</path>\n</read_file>" },
      { role: "user", content: wrapped("text of a") },
      { role: "assistant", content: "Done." },
    ]);
    expect(summaryHistory(entries, typed).messages[1]).toEqual({
      role: "assistant",
      content: "Reading.\n\n<read_file>\n<path>a.ts</path>\n</read_file>",
    });
  });

  test("a body reply earlier in the conversation goes as body text in a native request", () => {
    const body = answer("<read_file>\n<path>a.ts</path>\n</read_file>");
    const entries = [user("go"), body, step("text of a")];
    expect(toHistory(entries, typed, native).messages).toEqual(toHistory(entries, typed, roomy).messages);
  });

  test("the tool definitions count toward the size, and a left-out result keeps its role and id", () => {
    const entries: ChatEntry[] = [
      user("go"),
      ...[0, 1, 2, 3, 4].flatMap((index) => [called(`c${index}`), step(lines(100))]),
    ];
    const toolsSize = JSON.stringify(definitions).length;
    const whole = toHistory(entries, typed, native);
    const characters = whole.messages.reduce(
      (total, message) =>
        total +
        message.content.length +
        (message.role === "assistant" && message.toolCall
          ? message.toolCall.name.length + message.toolCall.arguments.length
          : 0),
      SYSTEM.length + toolsSize,
    );
    // [>]: A context the history fits without the tools, but not with them.
    const contextSize = Math.ceil(((characters - toolsSize / 2) / 4) * (8 / 7));
    const cut = toHistory(entries, typed, { ...native, contextSize });
    expect(toHistory(entries, typed, { ...roomy, contextSize }).leftOut).toBe(0);
    // [>]: Five steps, the last three always whole: the block is capped at the two that may go.
    expect(cut.leftOut).toBe(2);
    expect(cut.messages[2]).toEqual({
      role: "tool",
      content: "[result left out to save context: 100 lines]",
      toolCallId: "c0",
    });
  });
});
