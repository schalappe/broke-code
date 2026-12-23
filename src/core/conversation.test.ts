import { describe, expect, test } from "bun:test";
import {
  type ConversationRecord,
  conversationExcerpt,
  conversationsOverLimit,
  conversationTitle,
  filterConversations,
  isConversationId,
  newConversationId,
  parseConversation,
  parseSummary,
  serializeConversation,
  serializeSummary,
  summarize,
} from "./conversation";
import type { ChatEntry } from "./protocol";

const ID = "0b0d4c1e-8f9a-4c3b-9d2e-1a2b3c4d5e6f";

function record(overrides: Partial<ConversationRecord> = {}): ConversationRecord {
  return {
    version: 2,
    id: ID,
    createdAt: 1000,
    updatedAt: 2000,
    provider: "Ollama",
    model: "m",
    entries: [
      {
        role: "user",
        content: "explain @a.ts",
        mentions: [{ path: "a.ts", kind: "file", status: "attached", lines: 1 }],
        modelText: "explain @a.ts\n\n@a.ts (file, 1 line)",
      },
      { role: "assistant", reasoning: "Plan.", content: "Answer", status: "done" },
    ],
    ...overrides,
  };
}

const parse = (value: unknown) => parseConversation(JSON.stringify(value));

describe("conversation record", () => {
  test("reads back what it wrote", () => {
    expect(parseConversation(serializeConversation(record()))).toEqual({ ok: true, record: record() });
  });

  test("reads back an agent turn: a reply with its call, its tool steps, and a halted reply", () => {
    const answer = "Let me look.\n<read_file>\n<path>a.ts</path>\n</read_file>";
    const turn = record({
      entries: [
        { role: "user", content: "explain", mentions: [], modelText: "explain" },
        {
          role: "assistant",
          reasoning: "",
          content: answer,
          status: "done",
          call: { name: "read_file", args: { path: "a.ts" }, start: 13, end: answer.length },
        },
        { role: "tool", name: "read_file", args: { path: "a.ts" }, status: "ok", text: "@a.ts (file, 1 line)" },
        {
          role: "assistant",
          reasoning: "",
          content: "<read_file>",
          status: "done",
          malformedCall: { start: 0, end: 11 },
        },
        { role: "tool", name: "read_file", args: {}, status: "malformed", text: "The <read_file> tag never closes." },
        { role: "assistant", reasoning: "", content: "<nope></nope>", status: "halted", haltReason: "malformedCalls" },
        { role: "tool", name: "unknown", args: {}, status: "error", text: "boom" },
        {
          role: "assistant",
          reasoning: "",
          content: "Reading.",
          status: "done",
          call: { name: "read_file", args: { path: "a.ts" }, start: 8, end: 8 },
          toolCall: { id: "c1", name: "read_file", arguments: '{"path":"a.ts"}' },
        },
        { role: "tool", name: "read_file", args: { path: "a.ts" }, status: "ok", text: "@a.ts (file, 1 line)" },
      ],
    });
    expect(parseConversation(serializeConversation(turn))).toEqual({ ok: true, record: turn });
  });

  test("reads back @problems mentions: attached with their count, and noProblems", () => {
    const withProblems = record({
      entries: [
        {
          role: "user",
          content: "fix @problems",
          mentions: [{ path: "problems", kind: "problems", status: "attached", lines: 2 }],
          modelText: "fix @problems",
        },
        {
          role: "user",
          content: "again @problems",
          mentions: [{ path: "problems", kind: "problems", status: "noProblems" }],
          modelText: "again @problems",
        },
      ],
    });
    expect(parseConversation(serializeConversation(withProblems))).toEqual({ ok: true, record: withProblems });
  });

  test("reads back a PDF mention with no selectable text, the record still at version 2", () => {
    const scan = record({
      entries: [
        {
          role: "user",
          content: "summarize @scan.pdf",
          mentions: [{ path: "scan.pdf", kind: "file", status: "noSelectableText" }],
          modelText: "summarize @scan.pdf",
        },
      ],
    });
    const serialized = serializeConversation(scan);
    expect(JSON.parse(serialized).version).toBe(2);
    expect(parseConversation(serialized)).toEqual({ ok: true, record: scan });
  });

  test("reads back @diff mentions: attached with their line count, noChanges, noRepository, and gitUnavailable", () => {
    const statuses = ["noChanges", "noRepository", "gitUnavailable"] as const;
    const withDiff = record({
      entries: [
        {
          role: "user",
          content: "review @diff",
          mentions: [{ path: "diff", kind: "diff", status: "attached", lines: 9 }],
          modelText: "review @diff",
        },
        ...statuses.map((status) => ({
          role: "user" as const,
          content: "again @diff",
          mentions: [{ path: "diff", kind: "diff" as const, status }],
          modelText: "again @diff",
        })),
      ],
    });
    expect(parseConversation(serializeConversation(withDiff))).toEqual({ ok: true, record: withDiff });
  });

  test("reads back @selection mentions: attached with their range, noEditor, and emptySelection", () => {
    const withSelection = record({
      entries: [
        {
          role: "user",
          content: "explain @selection",
          mentions: [
            {
              path: "selection",
              kind: "selection",
              status: "attached",
              lines: 3,
              range: { path: "src/app.ts", start: 10, end: 12 },
            },
          ],
          modelText: "explain @selection",
        },
        {
          role: "user",
          content: "again @selection",
          mentions: [
            { path: "selection", kind: "selection", status: "noEditor" },
            { path: "selection", kind: "selection", status: "emptySelection" },
            { path: "selection", kind: "selection", status: "outsideWorkspace" },
          ],
          modelText: "again @selection",
        },
      ],
    });
    expect(parseConversation(serializeConversation(withSelection))).toEqual({ ok: true, record: withSelection });
  });

  test("refuses a mention whose range has another shape", () => {
    const mention = { path: "selection", kind: "selection", status: "attached", lines: 1 };
    for (const range of [
      null,
      "src/app.ts 1-2",
      { start: 1, end: 2 },
      { path: "a.ts", start: 0, end: 2 },
      { path: "a.ts", start: 3, end: 2 },
      { path: "a.ts", start: 1.5, end: 2 },
      { path: "a.ts", start: 1 },
    ]) {
      const entries = [{ role: "user", content: "x", mentions: [{ ...mention, range }], modelText: "x" }];
      expect(parse({ ...record(), entries })).toEqual({ ok: false, reason: "invalid entry 0" });
    }
  });

  test("reads back a partial @diff's failed folder count", () => {
    const partial = record({
      entries: [
        {
          role: "user",
          content: "review @diff",
          mentions: [{ path: "diff", kind: "diff", status: "attached", lines: 9, failedFolders: 1 }],
          modelText: "review @diff",
        },
      ],
    });
    expect(parseConversation(serializeConversation(partial))).toEqual({ ok: true, record: partial });
  });

  test("refuses a failed folder count that is not a positive whole number", () => {
    const mention = { path: "diff", kind: "diff", status: "attached", lines: 9 };
    for (const failedFolders of [null, "1", 0, -1, 1.5]) {
      const entries = [{ role: "user", content: "x", mentions: [{ ...mention, failedFolders }], modelText: "x" }];
      expect(parse({ ...record(), entries })).toEqual({ ok: false, reason: "invalid entry 0" });
    }
  });

  test("reads back how each write step was approved: accepted, rejected, or auto", () => {
    const step = { role: "tool", name: "write_file", args: { path: "a.ts", content: "x" }, text: "t" } as const;
    const turn = record({
      entries: [
        { role: "user", content: "write", mentions: [], modelText: "write" },
        { ...step, status: "ok", approval: "accepted" },
        { ...step, status: "error", approval: "rejected" },
        { ...step, status: "ok", approval: "auto" },
      ],
    });
    expect(parseConversation(serializeConversation(turn))).toEqual({ ok: true, record: turn });
  });

  test("reads back an undone write step, and refuses an undone mark of another shape", () => {
    const step = { role: "tool", name: "edit_file", args: { path: "a.ts" }, status: "ok", text: "t" } as const;
    const undone = record({
      entries: [
        { role: "user", content: "edit", mentions: [], modelText: "edit" },
        { ...step, approval: "accepted", undone: true },
      ],
    });
    expect(parseConversation(serializeConversation(undone))).toEqual({ ok: true, record: undone });
    for (const mark of [false, null, "true", 1]) {
      expect(parse({ ...record(), entries: [{ ...step, undone: mark }] })).toEqual({
        ok: false,
        reason: "invalid entry 0",
      });
    }
  });

  test("reads back a step a script made, and refuses a script mark of another shape", () => {
    const step = { role: "tool", name: "edit_file", args: { path: "a.ts" }, status: "ok", text: "t" } as const;
    const scripted = record({
      entries: [
        { role: "user", content: "edit", mentions: [], modelText: "edit" },
        { ...step, fromScript: true },
        { role: "tool", name: "run_script", args: { code: "await edit_file({})" }, status: "ok", text: "done" },
      ],
    });
    expect(parseConversation(serializeConversation(scripted))).toEqual({ ok: true, record: scripted });
    for (const mark of [false, null, "true", 1]) {
      expect(parse({ ...record(), entries: [{ ...step, fromScript: mark }] })).toEqual({
        ok: false,
        reason: "invalid entry 0",
      });
    }
  });

  test("reads back a write step's line counts, and refuses counts of another shape", () => {
    const step = { role: "tool", name: "edit_file", args: { path: "a.ts" }, status: "ok", text: "t" } as const;
    const counted = record({
      entries: [
        { role: "user", content: "edit", mentions: [], modelText: "edit" },
        { ...step, approval: "accepted", lines: { added: 4, removed: 0 } },
      ],
    });
    expect(parseConversation(serializeConversation(counted))).toEqual({ ok: true, record: counted });
    for (const lines of [null, 4, { added: 4 }, { added: -1, removed: 0 }, { added: 1.5, removed: 0 }, "4"]) {
      expect(parse({ ...record(), entries: [{ ...step, lines }] })).toEqual({ ok: false, reason: "invalid entry 0" });
    }
  });

  test("reads back a summary entry, and refuses a summary mark of another shape", () => {
    const summarized = record({
      entries: [
        { role: "user", content: "x", mentions: [], modelText: "x" },
        { role: "assistant", reasoning: "", content: "Answer", status: "done" },
        { role: "assistant", reasoning: "", content: "The goal is x.", status: "done", summary: true },
      ],
    });
    expect(parseConversation(serializeConversation(summarized))).toEqual({ ok: true, record: summarized });
    for (const summary of [false, null, "true", 1]) {
      const entries = [{ role: "assistant", reasoning: "", content: "s", status: "done", summary }];
      expect(parse({ ...record(), entries })).toEqual({ ok: false, reason: "invalid entry 0" });
    }
  });

  test("reads back a reply halted on a full context before its request, with no content", () => {
    const halted = record({
      entries: [
        { role: "user", content: "x", mentions: [], modelText: "x" },
        { role: "assistant", reasoning: "", content: "", status: "halted", haltReason: "contextFull" },
      ],
    });
    expect(parseConversation(serializeConversation(halted))).toEqual({ ok: true, record: halted });
  });

  test("reads back a reply failed on an internal error, and refuses one without its message", () => {
    const failed = record({
      entries: [
        { role: "user", content: "x", mentions: [], modelText: "x" },
        {
          role: "assistant",
          reasoning: "",
          content: "",
          status: "failed",
          error: { kind: "internal", message: "bug" },
        },
      ],
    });
    expect(parseConversation(serializeConversation(failed))).toEqual({ ok: true, record: failed });
    const [user] = failed.entries;
    const noMessage = { role: "assistant", reasoning: "", content: "", status: "failed", error: { kind: "internal" } };
    expect(parse({ ...failed, entries: [user, noMessage] }).ok).toBe(false);
  });

  test("brings back an in-flight reply as stopped, partial text kept", () => {
    for (const status of ["waiting", "streaming"]) {
      const saved = record({
        entries: [
          { role: "user", content: "Hi", mentions: [], modelText: "Hi" },
          { role: "assistant", reasoning: "", content: "Partial ", status: status as "waiting" },
        ],
      });
      const parsed = parseConversation(serializeConversation(saved));
      expect(parsed).toMatchObject({ ok: true, record: { entries: [{}, { content: "Partial ", status: "stopped" }] } });
    }
  });

  test("accepts times up to the last date JavaScript can show", () => {
    expect(parse({ ...record(), createdAt: 0, updatedAt: 8.64e15 })).toMatchObject({ ok: true });
  });

  test("reads back a user entry's skill, and an entry without one as a message without a skill", () => {
    const withSkill = record({
      entries: [
        {
          role: "user",
          content: "/grilling x",
          mentions: [],
          skill: { name: "grilling", status: "loaded" },
          modelText: "Skill",
        },
        {
          role: "user",
          content: "/grilling y",
          mentions: [],
          skill: { name: "grilling", status: "failed" },
          modelText: "No",
        },
        { role: "user", content: "plain", mentions: [], modelText: "plain" },
      ],
    });
    const parsed = parse(withSkill);
    expect(parsed).toEqual({ ok: true, record: withSkill });
    expect(parsed.ok && "skill" in parsed.record.entries[2]!).toBe(false);
  });

  test("refuses a user entry whose skill has another shape", () => {
    for (const skill of [
      3,
      null,
      "grilling",
      { name: "grilling" },
      { name: 1, status: "loaded" },
      { name: "g", status: "ok" },
    ]) {
      const entries = [{ role: "user", content: "/g", mentions: [], skill, modelText: "g" }];
      expect(parse({ ...record(), entries })).toEqual({ ok: false, reason: "invalid entry 0" });
    }
  });

  test("rejects a record whose user entry has no model text", () => {
    const { modelText: _, ...user } = record().entries[0] as ConversationRecord["entries"][0] & { modelText: string };
    const parsed = parse({ ...record(), entries: [user] });
    expect(parsed.ok).toBe(false);
  });

  test("keeps a failed reply's error and drops fields it does not know", () => {
    const error = { kind: "rejected" as const, provider: "P", status: 500, detail: "boom" };
    const parsed = parse({
      ...record(),
      extra: "x",
      entries: [{ role: "assistant", reasoning: "", content: "", status: "failed", error: { ...error, junk: 1 } }],
    });
    expect(parsed).toEqual({
      ok: true,
      record: { ...record(), entries: [{ role: "assistant", reasoning: "", content: "", status: "failed", error }] },
    });
  });

  test("refuses a version 1 record, saying so: no migration, nothing was released with it", () => {
    expect(parse({ ...record(), version: 1 })).toEqual({ ok: false, reason: "unknown version 1" });
  });

  test("reads back every halt reason, the record still at version 2", () => {
    for (const haltReason of [
      "malformedCalls",
      "repeatedErrors",
      "repeatedReads",
      "stepLimit",
      "contextFull",
    ] as const) {
      const halted = record({
        entries: [{ role: "assistant", reasoning: "", content: "x", status: "halted", haltReason }],
      });
      const serialized = serializeConversation(halted);
      expect(JSON.parse(serialized).version).toBe(2);
      expect(parseConversation(serialized)).toEqual({ ok: true, record: halted });
    }
  });

  test("refuses a tool step or a call of the wrong shape, and a halt without its reason", () => {
    const user = { role: "user", content: "x", mentions: [], modelText: "x" };
    const reply = { role: "assistant", reasoning: "", content: "<a>b</a>", status: "done" };
    const step = { role: "tool", name: "read_file", args: { path: "a" }, status: "ok", text: "t" };
    const bad: unknown[] = [
      { ...step, status: "running" },
      { ...step, args: { path: 3 } },
      { ...step, args: ["a"] },
      { ...step, name: 1 },
      { ...step, text: undefined },
      { ...step, approval: "maybe" },
      { ...step, approval: null },
      { ...reply, call: { name: "a", args: {}, start: 0, end: 99 } },
      { ...reply, call: { name: "a", args: {}, start: 5, end: 2 } },
      { ...reply, call: { name: "a", args: {}, start: -1, end: 2 } },
      { ...reply, call: { name: "a", start: 0, end: 2 } },
      { ...reply, malformedCall: { start: 0, end: 99 } },
      { ...reply, malformedCall: { start: 5, end: 2 } },
      { ...reply, malformedCall: { start: "0", end: 2 } },
      { ...reply, malformedCall: null },
      { ...reply, toolCall: { id: "", name: "a", arguments: "{}" } },
      { ...reply, toolCall: { id: "c1", name: "a" } },
      { ...reply, toolCall: { id: "c1", name: 1, arguments: "{}" } },
      { ...reply, toolCall: null },
      { ...reply, status: "halted" },
      { ...reply, status: "halted", haltReason: "tired" },
      { ...reply, status: "done", haltReason: "stepLimit" },
      { ...reply, status: "done", haltReason: "contextFull" },
    ];
    for (const entry of bad) {
      expect(parse({ ...record(), entries: [user, entry] }).ok).toBe(false);
    }
  });

  test("refuses an unknown version, invalid JSON, and a malformed shape, saying why", () => {
    const bad: unknown[] = [
      { ...record(), version: 3 },
      { ...record(), id: "../escape" },
      { ...record(), updatedAt: "yesterday" },
      { ...record(), updatedAt: 1e100 },
      { ...record(), updatedAt: 8.64e15 + 1 },
      { ...record(), updatedAt: 1.5 },
      { ...record(), createdAt: -1 },
      { ...record(), provider: 3 },
      { ...record(), entries: "none" },
      { ...record(), entries: [{ role: "system", content: "x" }] },
      {
        ...record(),
        entries: [{ role: "user", content: "x", mentions: [{ path: "a", kind: "pipe", status: "attached" }] }],
      },
      { ...record(), entries: [{ role: "assistant", reasoning: "", content: "", status: "lost" }] },
      {
        ...record(),
        entries: [
          { role: "assistant", reasoning: "", content: "", status: "failed", error: { kind: "nope", provider: "P" } },
        ],
      },
      {
        ...record(),
        entries: [
          {
            role: "assistant",
            reasoning: "",
            content: "",
            status: "failed",
            error: { kind: "invalidKey", provider: "P" },
          },
        ],
      },
      null,
    ];
    for (const value of bad) {
      const parsed = parse(value);
      expect(parsed.ok).toBe(false);
      if (!parsed.ok) expect(parsed.reason).not.toBe("");
    }
    expect(parseConversation("{not json")).toMatchObject({ ok: false });
    expect(parse({ ...record(), version: 3 })).toEqual({ ok: false, reason: "unknown version 3" });
  });
});

describe("conversation title", () => {
  const user = (content: string) => ({ role: "user" as const, content, mentions: [] });

  test("is the first user message with its whitespace collapsed", () => {
    expect(conversationTitle([user("  fix\n\tthe   bug "), user("second")])).toBe("fix the bug");
  });

  test("cuts a long message to 60 characters and an ellipsis", () => {
    const long = `${"a".repeat(59)}é bcd`;
    expect(conversationTitle([user(long)])).toBe(`${"a".repeat(59)}é…`);
    expect(conversationTitle([user("b".repeat(60))])).toBe("b".repeat(60));
  });

  test("never splits a character made of two code units", () => {
    expect(conversationTitle([user("😀".repeat(61))])).toBe(`${"😀".repeat(60)}…`);
  });

  test("summarizes a record by id, title, update time, and count of user messages", () => {
    expect(summarize(record())).toEqual({ id: ID, title: "explain @a.ts", updatedAt: 2000, messages: 1 });
  });
});

describe("conversation summary", () => {
  const summary = (overrides: Record<string, unknown> = {}) =>
    parseSummary(JSON.stringify({ version: 2, id: ID, title: "t", updatedAt: 2000, ...overrides }));

  test("reads back the row it wrote, under the record's version", () => {
    const text = serializeSummary(record());
    expect(JSON.parse(text)).toEqual({ version: 2, id: ID, title: "explain @a.ts", updatedAt: 2000, messages: 1 });
    expect(parseSummary(text)).toEqual({ id: ID, title: "explain @a.ts", updatedAt: 2000, messages: 1 });
  });

  test("reads a summary written before the message count without one, and refuses a count that is not whole", () => {
    expect(summary()).toEqual({ id: ID, title: "t", updatedAt: 2000 });
    expect(summary({ messages: 0 })).toEqual({ id: ID, title: "t", updatedAt: 2000, messages: 0 });
    for (const messages of [-1, 1.5, "2", null]) expect(summary({ messages })).toBeUndefined();
  });

  test("refuses a summary of a version 1 record, so the record reports its own version", () => {
    expect(summary({ version: 1 })).toBeUndefined();
  });

  test("refuses an id that is not one the store makes", () => {
    expect(summary({ id: "../escape" })).toBeUndefined();
  });

  test("refuses a time that is not whole milliseconds within the Date range", () => {
    for (const updatedAt of [-1, 1.5, 8.64e15 + 1, "2000"]) {
      expect(summary({ updatedAt })).toBeUndefined();
    }
  });
});

describe("conversation id", () => {
  test("accepts a new id and refuses anything that could name another file", () => {
    expect(isConversationId(newConversationId())).toBe(true);
    for (const id of ["", "a/b", "..", `${ID}.json`, `${ID}/`, ID.toUpperCase(), `../${ID}`, 7]) {
      expect(isConversationId(id)).toBe(false);
    }
  });
});

describe("conversations over the limit", () => {
  const summaries = (count: number) =>
    Array.from({ length: count }, (_, index) => ({ id: `c${index}`, title: "t", updatedAt: index }));

  test("keeps 50: lists the oldest beyond them, oldest first", () => {
    expect(conversationsOverLimit(summaries(50), ["c49"])).toEqual([]);
    expect(conversationsOverLimit(summaries(52).reverse(), ["c51"])).toEqual(["c0", "c1"]);
  });

  test("never lists a kept conversation, even when it is the oldest", () => {
    expect(conversationsOverLimit(summaries(51), ["c0"])).toEqual(["c1"]);
    expect(conversationsOverLimit(summaries(52), ["c50", "c0", "absent"])).toEqual(["c1", "c2"]);
  });
});

describe("history filter", () => {
  const rows = [
    { id: "a", title: "Fix the Parser", updatedAt: 3 },
    { id: "b", title: "Résumé of the release", updatedAt: 2 },
    { id: "c", title: "parse the logs", updatedAt: 1 },
  ];
  const ids = (query: string) => filterConversations(rows, query).map((row) => row.id);

  test("keeps the titles containing the query, ignoring case, in the order given", () => {
    expect(ids("PARSE")).toEqual(["a", "c"]);
    expect(ids("the l")).toEqual(["c"]);
  });

  test("ignores the query's surrounding whitespace", () => {
    expect(ids("  parser\t")).toEqual(["a"]);
  });

  test("an empty or whitespace-only query keeps every row", () => {
    expect(ids("")).toEqual(["a", "b", "c"]);
    expect(ids("   ")).toEqual(["a", "b", "c"]);
  });

  test("folds no accent", () => {
    expect(ids("resume")).toEqual([]);
    expect(ids("résumé")).toEqual(["b"]);
  });

  test("no title containing the query keeps no row", () => {
    expect(ids("deploy")).toEqual([]);
  });
});

describe("history content search", () => {
  const user = (content: string, modelText = content) => ({ role: "user" as const, content, mentions: [], modelText });
  const answer = (content: string, extra: Partial<ChatEntry & { role: "assistant" }> = {}) => ({
    role: "assistant" as const,
    reasoning: "",
    content,
    status: "done" as const,
    ...extra,
  });
  const excerpt = (entries: ConversationRecord["entries"], needle: string) => conversationExcerpt(entries, needle);

  test("a query found only in an answer gives an excerpt of that answer", () => {
    const entries = [user("How does it work?"), answer("The parser reads the first block.")];
    expect(excerpt(entries, "parser reads")).toBe("The parser reads the first block.");
  });

  test("gives the example's excerpt: 30 characters before the match, whitespace collapsed", () => {
    const entries = [answer("First line.\n\nThe parser reads the first call-shaped block and stops there.")];
    expect(excerpt(entries, "call-shaped")).toBe("…e. The parser reads the first call-shaped block and stops there.");
  });

  test("finds a user message as typed, not the text the model received for its mentions", () => {
    const entries = [user("explain @a.ts", "explain @a.ts\n\n@a.ts (file)\nconst secretValue = 1;")];
    expect(excerpt(entries, "explain")).toBe("explain @a.ts");
    expect(excerpt(entries, "secretvalue")).toBeUndefined();
  });

  test("never finds a tool result, a tool step's arguments, reasoning, or the call block", () => {
    const content = "Let me look.\n<read_file>\n<path>notes.md</path>\n</read_file>";
    const entries: ConversationRecord["entries"] = [
      user("Look"),
      answer(content, {
        reasoning: "I should check the hidden plan.",
        call: { name: "read_file", args: { path: "notes.md" }, start: 13, end: content.length },
      }),
      { role: "tool", name: "read_file", args: { path: "notes.md" }, status: "ok", text: "deploy steps inside" },
    ];
    expect(excerpt(entries, "hidden plan")).toBeUndefined();
    expect(excerpt(entries, "deploy steps")).toBeUndefined();
    expect(excerpt(entries, "notes.md")).toBeUndefined();
    expect(excerpt(entries, "read_file")).toBeUndefined();
    expect(excerpt(entries, "let me look")).toBe("Let me look.");
  });

  test("never finds an error text", () => {
    const error = { kind: "unreachable" as const, provider: "P", baseUrl: "http://x", cause: "connection refused" };
    const entries = [answer("", { status: "failed", error })];
    expect(excerpt(entries, "refused")).toBeUndefined();
  });

  test("finds a summary and the partial text of a failed reply", () => {
    const entries = [
      answer("Summary: we renamed the parser.", { summary: true }),
      answer("Half an explanation of the lexer", { status: "failed" }),
    ];
    expect(excerpt(entries, "renamed")).toBe("Summary: we renamed the parser.");
    expect(excerpt(entries, "the lexer")).toBe("Half an explanation of the lexer");
  });

  test("ignores whitespace runs and letter case, but not accents", () => {
    const entries = [answer("The  Résumé\tof\n the RELEASE")];
    expect(excerpt(entries, "résumé of the release")).toBe("The Résumé of the RELEASE");
    expect(excerpt(entries, "resume")).toBeUndefined();
  });

  test("a match never spans two entries", () => {
    const entries = [user("open the"), answer("parser file")];
    expect(excerpt(entries, "the parser")).toBeUndefined();
  });

  test("the excerpt comes from the first entry that matches", () => {
    const entries = [user("fix the parser"), answer("the parser is fixed")];
    expect(excerpt(entries, "parser")).toBe("fix the parser");
  });

  test("a match at the start has no leading mark", () => {
    expect(excerpt([answer("parser first, then more")], "parser")).toBe("parser first, then more");
  });

  test("a text of 200 characters matched at its start gives its first 120 characters and a mark", () => {
    const text = `needle ${"x".repeat(193)}`;
    expect(excerpt([answer(text)], "needle")).toBe(`${text.slice(0, 120)}…`);
  });

  test("a match in the middle of a long text gives a mark, 120 characters, and a mark", () => {
    const text = `${"a".repeat(100)}needle${"b".repeat(200)}`;
    expect(excerpt([answer(text)], "needle")).toBe(`…${"a".repeat(30)}needle${"b".repeat(84)}…`);
  });

  test("counts characters as code points", () => {
    const text = `${"😀".repeat(40)}needle`;
    expect(excerpt([answer(text)], "needle")).toBe(`…${"😀".repeat(30)}needle`);
  });
});
