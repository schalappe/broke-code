import { describe, expect, test } from "bun:test";
import {
  bodyCallBlock,
  exampleCall,
  followingReads,
  type ParsedReply,
  parseToolCall,
  readNativeCall,
  replyCut,
  type ToolSpec,
  toolDefinitions,
  toolTagName,
} from "./toolCalls";

const TOOLS: ToolSpec[] = [
  {
    name: "read_file",
    description: "Read a file.",
    args: [
      { name: "path", required: true, oneLine: true, description: "The file to read." },
      { name: "start_line", required: false, description: "The first line to read." },
    ],
  },
  {
    name: "write_file",
    description: "Write a file.",
    args: [
      { name: "path", required: true, description: "The file to write." },
      { name: "content", required: true, description: "The whole new content." },
    ],
  },
];

describe("parseToolCall", () => {
  test("returns the tool name and the raw values of a valid call with two arguments", () => {
    const answer = "I will write it.\n<write_file>\n<path>a.txt</path>\n<content>hello</content>\n</write_file>";
    expect(parseToolCall(answer, TOOLS)).toEqual({
      kind: "call",
      name: "write_file",
      args: { path: "a.txt", content: "hello" },
      start: 17,
      end: answer.length,
    });
  });

  test("returns no call for a reply without a tag", () => {
    expect(parseToolCall("The answer is 42.", TOOLS)).toEqual({ kind: "none" });
  });

  test("returns a malformed reply for an empty answer, whitespace only included", () => {
    const empty: ParsedReply = {
      kind: "malformed",
      message: "Your reply was empty. Call a tool, or write your answer to the user.",
      start: 0,
      end: 0,
    };
    expect(parseToolCall("", TOOLS)).toEqual(empty);
    expect(parseToolCall(" \n\t\r\n", TOOLS)).toEqual(empty);
  });

  test("returns no call for a call inside a fenced block", () => {
    const answer = "Call it like this:\n```\n<read_file>\n<path>a.txt</path>\n</read_file>\n```\nDone.";
    expect(parseToolCall(answer, TOOLS)).toEqual({ kind: "none" });
  });

  test("returns no call for a call inside an inline code span", () => {
    expect(parseToolCall("Write `<read_file><path>a</path></read_file>`.", TOOLS)).toEqual({ kind: "none" });
    expect(parseToolCall("Write ``\n<read_file><path>a</path></read_file>\n`` to read.", TOOLS)).toEqual({
      kind: "none",
    });
  });

  test("parses a call after a fenced block between two lone backticks, which form no span", () => {
    const call = "<read_file>\n<path>a.txt</path>\n</read_file>";
    const answer = `A \` here.\n~~~\nx\n~~~\n${call}\nand \` there.`;
    expect(parseToolCall(answer, TOOLS)).toMatchObject({ kind: "call", name: "read_file", args: { path: "a.txt" } });
  });

  test("returns the first of two calls and ignores the second, with no error", () => {
    const first = "<read_file>\n<path>a.txt</path>\n</read_file>";
    const answer = `${first}\n<read_file>\n<path>b.txt</path>\n</read_file>`;
    expect(parseToolCall(answer, TOOLS)).toEqual({
      kind: "call",
      name: "read_file",
      args: { path: "a.txt" },
      start: 0,
      end: first.length,
    });
  });

  test("ignores everything after the first call, even a malformed block", () => {
    const first = "<read_file>\n<path>a.txt</path>\n</read_file>";
    expect(parseToolCall(`${first}\n<nope>\n</nope>`, TOOLS)).toMatchObject({ kind: "call", end: first.length });
  });

  test("drops every leading and trailing line break of a one-line argument, even on one side only", () => {
    for (const path of ["a.txt\n", "\na.txt", "\r\n\na.txt\n\r\n", "\na.txt\n"]) {
      const answer = `<read_file>\n<path>${path}</path>\n</read_file>`;
      expect(parseToolCall(answer, TOOLS)).toMatchObject({ kind: "call", args: { path: "a.txt" } });
    }
  });

  test("keeps a one-sided line break of an argument that may span lines", () => {
    const answer = "<write_file>\n<path>a.txt</path>\n<content>hello\n</content>\n</write_file>";
    expect(parseToolCall(answer, TOOLS)).toMatchObject({ kind: "call", args: { content: "hello\n" } });
  });

  test("reads a call after a fenced block that quotes one", () => {
    const answer = "```\n<read_file>\n<path>a</path>\n</read_file>\n```\n<read_file>\n<path>b</path>\n</read_file>";
    expect(parseToolCall(answer, TOOLS)).toMatchObject({
      kind: "call",
      args: { path: "b" },
      start: answer.lastIndexOf("<read_file>"),
    });
  });

  test("treats a tag that does not start a line as plain text", () => {
    expect(parseToolCall("Use <b>bold</b> and <div>x</div>.", TOOLS)).toEqual({ kind: "none" });
    expect(parseToolCall("Run: <read_file><path>a</path></read_file>", TOOLS)).toEqual({ kind: "none" });
  });

  test("reads an outer tag indented with spaces or tabs as starting a line, with start at its <", () => {
    const answer = "Reading.\n  <read_file>\n  <path>a</path>\n  </read_file>";
    expect(parseToolCall(answer, TOOLS)).toEqual({
      kind: "call",
      name: "read_file",
      args: { path: "a" },
      start: answer.indexOf("<read_file>"),
      end: answer.length,
    });
    expect(parseToolCall("\t<read_file><path>b</path></read_file>", TOOLS)).toMatchObject({ kind: "call", start: 1 });
    expect(parseToolCall(" \t <read_file><path>c</path></read_file>", TOOLS)).toMatchObject({ start: 3 });
  });

  test("treats a tag whose name is not snake_case, or that has attributes, as plain text", () => {
    expect(parseToolCall("<Read_File><path>a</path></Read_File>", TOOLS)).toEqual({ kind: "none" });
    expect(parseToolCall("<read-file><path>a</path></read-file>", TOOLS)).toEqual({ kind: "none" });
    expect(parseToolCall('<read_file id="1"><path>a</path></read_file>', TOOLS)).toEqual({ kind: "none" });
  });

  test("treats a line-start tag of an unknown name that never closes as plain text, and keeps scanning", () => {
    expect(parseToolCall("<br>\nSee below.", TOOLS)).toEqual({ kind: "none" });
    const answer = "<p>\nReading it.\n<read_file>\n<path>a</path>\n</read_file>";
    expect(parseToolCall(answer, TOOLS)).toMatchObject({ kind: "call", start: answer.indexOf("<read_file>") });
  });

  test("stays fast on many line-start unknown tags that never close, before a call", () => {
    const answer = `${"<p>\n".repeat(262144)}<read_file>\n<path>a</path>\n</read_file>`;
    const started = performance.now();
    expect(parseToolCall(answer, TOOLS)).toMatchObject({ kind: "call", args: { path: "a" } });
    expect(performance.now() - started).toBeLessThan(1000);
  });

  test("stays fast on many line-start unknown tags of distinct names that never close, before a call", () => {
    const tags = Array.from({ length: 40000 }, (_, index) => `<p${index}>\n`).join("");
    const answer = `${tags}<read_file>\n<path>a</path>\n</read_file>`;
    expect(answer.length).toBeGreaterThan(340000);
    const started = performance.now();
    expect(parseToolCall(answer, TOOLS)).toMatchObject({ kind: "call", args: { path: "a" } });
    expect(performance.now() - started).toBeLessThan(1000);
  });

  test("stays fast on one long line full of tags, before a call", () => {
    const answer = `${"x<a>".repeat(240000)}\n<read_file>\n<path>a</path>\n</read_file>`;
    const started = performance.now();
    expect(parseToolCall(answer, TOOLS)).toMatchObject({ kind: "call", args: { path: "a" } });
    expect(performance.now() - started).toBeLessThan(1000);
  });

  test("stays fast on many inline code spans, before a call", () => {
    const answer = `${"a `x` ".repeat(64000)}\n<read_file>\n<path>a</path>\n</read_file>`;
    const started = performance.now();
    expect(parseToolCall(answer, TOOLS)).toMatchObject({ kind: "call", args: { path: "a" } });
    expect(performance.now() - started).toBeLessThan(1000);
  });

  test("reports a known tool as never closing when its only closing tags come before it", () => {
    const answer = "</read_file>\n<read_file>\n<path>a</path>";
    const parsed = parseToolCall(answer, TOOLS);
    expect(parsed).toMatchObject({ kind: "malformed", start: answer.indexOf("<read_file>"), end: answer.length });
    expect(malformedMessage(answer)).toContain("The <read_file> tag never closes");
  });

  test("closes the outer tag at its first closing tag after it, not at one before it", () => {
    const answer = "Text </read_file> first.\n<read_file>\n<path>a</path>\n</read_file>\n</read_file>";
    expect(parseToolCall(answer, TOOLS)).toMatchObject({
      kind: "call",
      args: { path: "a" },
      start: answer.indexOf("<read_file>"),
      end: answer.indexOf("</read_file>\n</read_file>") + "</read_file>".length,
    });
  });
});

/** The message of a malformed result, failing the test on any other kind. */
function malformedMessage(answer: string): string {
  const parsed = parseToolCall(answer, TOOLS);
  if (parsed.kind !== "malformed") throw new Error(`expected malformed, got ${JSON.stringify(parsed)}`);
  return parsed.message;
}

const READ_FILE_SHAPE = "<read_file>\n<path>…</path>\n<start_line>…</start_line>\n</read_file>";

describe("parseToolCall on a malformed call", () => {
  test("reports an outer tag that never closes, naming it, up to the end of the answer", () => {
    const answer = "Reading.\n<read_file>\n<path>a.txt</path>\n";
    expect(parseToolCall(answer, TOOLS)).toMatchObject({ kind: "malformed", start: 9, end: answer.length });
    const message = malformedMessage(answer);
    expect(message).toContain("<read_file>");
    expect(message).toContain("never closes");
    expect(message).toContain(READ_FILE_SHAPE);
  });

  test("reports an unknown snake_case tool at a line start, listing the known tools", () => {
    const answer = "<delete_file>\n<path>a</path>\n</delete_file>\nThen more.";
    expect(parseToolCall(answer, TOOLS)).toMatchObject({ kind: "malformed", start: 0, end: answer.indexOf("\nThen") });
    const message = malformedMessage(answer);
    expect(message).toContain("<delete_file>");
    expect(message).toContain("read_file, write_file");
    expect(message).toEndWith(`\n${exampleCall(TOOLS)}`);
  });

  test("reports a closed HTML-looking block at a line start as an unknown tool", () => {
    expect(malformedMessage("<div>\nhello\n</div>")).toContain("<div>");
  });

  test("reports a missing required argument, naming it", () => {
    const message = malformedMessage("<write_file>\n<path>a.txt</path>\n</write_file>");
    expect(message).toContain("missing the required argument <content>.");
    expect(message).toContain("<write_file>\n<path>…</path>\n<content>…</content>\n</write_file>");
  });

  test("names every missing required argument", () => {
    const message = malformedMessage("<write_file>\n</write_file>");
    expect(message).toContain("missing the required arguments <path>, <content>.");
  });

  test("accepts a call without its optional arguments", () => {
    expect(parseToolCall("<read_file>\n<path>a</path>\n</read_file>", TOOLS)).toMatchObject({
      kind: "call",
      args: { path: "a" },
    });
  });

  test("reports an argument unknown to the tool, naming it", () => {
    const message = malformedMessage("<read_file>\n<path>a</path>\n<encoding>utf8</encoding>\n</read_file>");
    expect(message).toContain("<encoding>");
    expect(message).toContain(READ_FILE_SHAPE);
  });

  test("reports text other than whitespace and argument tags inside the outer tag, quoting it", () => {
    const message = malformedMessage("<read_file>\nthe file is <path>a</path>\n</read_file>");
    expect(message).toContain("the file is");
    expect(message).toContain(READ_FILE_SHAPE);
    expect(malformedMessage("<read_file>\n<path>a</path>\ntrailing words\n</read_file>")).toContain("trailing words");
    expect(malformedMessage("<read_file>\n<Path>a</Path>\n</read_file>")).toContain("<Path>");
  });

  test("quotes at most 40 characters of the unexpected text, marking a cut with …", () => {
    const forty = "a".repeat(40);
    expect(malformedMessage(`<read_file>\n${forty}\n</read_file>`)).toContain(`"${forty}"`);
    expect(malformedMessage(`<read_file>\n${forty}bcd\n</read_file>`)).toContain(`"${forty}…"`);
  });

  test("reports an argument tag that never closes, naming it", () => {
    const message = malformedMessage("<read_file>\n<path>a.txt\n</read_file>");
    expect(message).toContain("<path>");
    expect(message).toContain("never closes");
  });

  test("reports an argument read a second time, naming it and the tool", () => {
    const message = malformedMessage("<read_file>\n<path>a</path>\n<path>b\n</read_file>");
    expect(message).toContain("<path> appears twice in <read_file>.");
    expect(message).toContain(READ_FILE_SHAPE);
    const interleaved = "<read_file>\n<path>a</path>\n<start_line>1</start_line>\n<path>b\n</read_file>";
    expect(malformedMessage(interleaved)).toContain("<path> appears twice in <read_file>.");
  });

  test("reports an argument written twice with both values closed", () => {
    const twice = "<read_file>\n<path>a</path>\n<path>b</path>\n</read_file>";
    expect(malformedMessage(twice)).toContain("<path> appears twice in <read_file>.");
    const interleaved = "<read_file>\n<path>a</path><start_line>1</start_line><path>b</path>\n</read_file>";
    expect(malformedMessage(interleaved)).toContain("<path> appears twice in <read_file>.");
  });

  test("reports the first problem: an unclosed outer tag before an unknown argument", () => {
    const message = malformedMessage("<read_file>\n<encoding>x</encoding>\n");
    expect(message).toContain("never closes");
    expect(message).not.toContain("<encoding>");
  });

  test("reports the first problem: unexpected text before a missing argument", () => {
    expect(malformedMessage("<write_file>\nhello\n</write_file>")).toContain("hello");
  });

  test("covers the whole block with start and end", () => {
    const block = "<read_file>\n<nope>x</nope>\n</read_file>";
    const answer = `Let me look.\n${block}\nok`;
    expect(parseToolCall(answer, TOOLS)).toMatchObject({ kind: "malformed", start: 13, end: 13 + block.length });
  });
});

/** The argument values of a call, failing the test on any other kind. */
function callArgs(answer: string): Record<string, string> {
  const parsed = parseToolCall(answer, TOOLS);
  if (parsed.kind !== "call") throw new Error(`expected a call, got ${JSON.stringify(parsed)}`);
  return parsed.args;
}

describe("parseToolCall argument values", () => {
  test("keep angle brackets, another tool's tags, and a fenced code block byte for byte", () => {
    const content = [
      "if (a < b && c > d) {}",
      "<read_file>",
      "<start_line>3</start_line>",
      "</read_file>",
      "```ts",
      "const x = `<content>`;",
      "```",
      "</content> inside the value",
      "  indented line\t",
    ].join("\n");
    const answer = `<write_file>\n<path>a.md</path>\n<content>\n${content}\n</content>\n</write_file>`;
    expect(callArgs(answer)).toEqual({ path: "a.md", content });
  });

  test("keep a value on the same line as its tags untouched, spaces included", () => {
    expect(callArgs("<read_file>\n<path>  a b.txt </path>\n</read_file>").path).toBe("  a b.txt ");
  });

  test("drop one leading and one trailing line break when the value sits on its own lines", () => {
    const answer = "<write_file>\n<path>a</path>\n<content>\n\n  two\n\n</content>\n</write_file>";
    expect(callArgs(answer).content).toBe("\n  two\n");
  });

  test("drop CRLF line breaks the same way", () => {
    const answer = "<write_file>\r\n<path>a</path>\r\n<content>\r\nline\r\n</content>\r\n</write_file>";
    expect(callArgs(answer)).toEqual({ path: "a", content: "line" });
  });

  test("keep a value untouched when only one side has a line break", () => {
    expect(callArgs("<write_file>\n<path>a</path>\n<content>\nline</content>\n</write_file>").content).toBe("\nline");
    expect(callArgs("<write_file>\n<path>a</path>\n<content>line\n</content>\n</write_file>").content).toBe("line\n");
  });

  test("read a value that is one line break, or nothing, as empty", () => {
    expect(callArgs("<write_file>\n<path>a</path>\n<content>\n</content>\n</write_file>").content).toBe("");
    expect(callArgs("<write_file>\n<path>a</path>\n<content>\r\n</content>\n</write_file>").content).toBe("");
    expect(callArgs("<write_file>\n<path>a</path>\n<content></content>\n</write_file>").content).toBe("");
  });

  test("end at the last closing tag before the outer close, so an earlier one stays in the value", () => {
    const answer = "<write_file>\n<path>a</path>\n<content>x</content>y</content>\n</write_file>";
    expect(callArgs(answer).content).toBe("x</content>y");
  });

  test("hold the tags of an earlier argument, which ends at its first closing tag before another argument", () => {
    const content = "<read_file>\n<path>x</path>\n</read_file>";
    const answer = `<write_file>\n<path>a.md</path>\n<content>\n${content}\n</content>\n</write_file>`;
    expect(callArgs(answer)).toEqual({ path: "a.md", content });
    const nested = "<path>x</path>\n<content>y</content>";
    expect(callArgs(`<write_file>\n<path>a.md</path>\n<content>\n${nested}\n</content>\n</write_file>`)).toEqual({
      path: "a.md",
      content: nested,
    });
  });

  test("hold their own tags in pairs, even followed by another argument's opening tag", () => {
    const content = "<content>x</content>\n<path>icon.svg</path>";
    const answer = `<write_file>\n<path>a.xml</path>\n<content>\n${content}\n</content>\n</write_file>`;
    expect(callArgs(answer)).toEqual({ path: "a.xml", content });
    const repeated = "<content>x</content>\n<content>y</content>";
    const twice = `<write_file>\n<path>a.xml</path>\n<content>\n${repeated}\n</content>\n</write_file>`;
    expect(callArgs(twice)).toEqual({ path: "a.xml", content: repeated });
  });

  test("hold their own opening tag without its pair, ending at the last closing tag", () => {
    const content = 'const tag = "<content>";';
    const answer = `<write_file>\n<content>\n${content}\n</content>\n<path>a.ts</path>\n</write_file>`;
    expect(callArgs(answer)).toEqual({ path: "a.ts", content });
  });

  test("stay fast on a body with many nested opening and closing tags", () => {
    const content = `${"<content>".repeat(100000)}x${"</content>\n<path>p</path>".repeat(100000)}`;
    const answer = `<write_file>\n<path>a</path>\n<content>${content}</content>\n</write_file>`;
    const started = performance.now();
    expect(callArgs(answer).content).toBe(content);
    expect(performance.now() - started).toBeLessThan(1000);
  });

  test("stay fast on a body with many repeated closing tags that never parses", () => {
    const body = `<path>${"x</path>y".repeat(200000)}</path>\n`;
    const started = performance.now();
    expect(malformedMessage(`<read_file>\n${body}stray text\n</read_file>`)).toContain("stray text");
    expect(performance.now() - started).toBeLessThan(1000);
  });

  test("round-trip quotes, backslashes, angle brackets, a code fence, and the call's own closing tags byte for byte", () => {
    const content = [
      `const quoted = "say \\"hi\\"" + 'it\\'s' + \`\${a}\`;`,
      "const path = 'C:\\\\Users\\\\me\\n';",
      "if (a < b && c > d) {}",
      "```ts",
      "const tag = `</write_file>`;",
      "```",
      "</write_file>",
      "</content>",
      "</content> then </write_file> on one line",
      "",
    ].join("\n");
    const answer = `Writing it.\n<write_file>\n<path>a.md</path>\n<content>\n${content}\n</content>\n</write_file>`;
    expect(parseToolCall(answer, TOOLS)).toEqual({
      kind: "call",
      name: "write_file",
      args: { path: "a.md", content },
      start: "Writing it.\n".length,
      end: answer.length,
    });
  });

  test("end the call at the closing tag after its last value, not at an earlier one inside a value", () => {
    const content = "before\n</write_file>\nafter";
    const call = `<write_file>\n<path>a</path>\n<content>\n${content}\n</content>\n</write_file>`;
    const answer = `${call}\nDone.\n</write_file>`;
    expect(parseToolCall(answer, TOOLS)).toMatchObject({ kind: "call", args: { content }, end: call.length });
  });

  test("end a value at the first closing tag followed by the call's closing tag, ignoring text after the call", () => {
    const call = "<write_file>\n<path>a</path>\n<content>x</content>\n</write_file>";
    const answer = `${call}\nThen y</content>\n</write_file>`;
    expect(parseToolCall(answer, TOOLS)).toMatchObject({ kind: "call", args: { content: "x" }, end: call.length });
  });

  test("end a value holding an unpaired opening tag and the call's closing tag at the close before the next argument", () => {
    const content = 'const tag = "<content>"; // </write_file>';
    const answer = `<write_file>\n<content>\n${content}\n</content>\n<path>a.ts</path>\n</write_file>`;
    expect(callArgs(answer)).toEqual({ path: "a.ts", content });
  });

  test("report an argument that never closes even when the call's closing tag stands in its value", () => {
    const answer = "<write_file>\n<path>a</path>\n<content>\nhello\n</write_file>\n";
    expect(parseToolCall(answer, TOOLS)).toMatchObject({ kind: "malformed", start: 0, end: answer.length - 1 });
    expect(malformedMessage(answer)).toContain(
      "The <content> argument tag never closes: end its value with </content>.",
    );
  });

  test("report text after the last value that is neither an argument nor the call's closing tag", () => {
    const answer = "<write_file>\n<path>a</path>\n<content>x</content>\nstray words\n</write_file>";
    expect(malformedMessage(answer)).toContain('Unexpected text inside <write_file>: "stray words".');
  });
});

test.each(["toolCalls.ts", "systemPrompt.ts"])("%s imports nothing from vscode or node:", async (file) => {
  const source = await Bun.file(`${import.meta.dir}/${file}`).text();
  const specifiers = [...source.matchAll(/(?:from|import)\s+"([^"]+)"/g)].map((match) => match[1]);
  expect(specifiers.length).toBeGreaterThan(0);
  expect(specifiers.filter((specifier) => specifier === "vscode" || specifier!.startsWith("node:"))).toEqual([]);
});

describe("replyCut", () => {
  const call = "<read_file>\n<path>a.txt</path>\n</read_file>";
  const result = '<tool_result tool="read_file" status="ok">';

  test("cuts at the end of the call a tool result written by the model follows", () => {
    expect(replyCut(`${call}\n${result}\nfine\n`, TOOLS, 0)).toEqual({
      cut: call.length,
      scanned: call.length + 1,
    });
  });

  test("does not cut on a result opening before any call, and moves the scan past it", () => {
    const answer = `${result}\nfine\n</tool_result>\nI will read it.`;
    expect(replyCut(answer, TOOLS, 0)).toEqual({ scanned: answer.length - "<tool_result".length + 1 });
  });

  test("does not cut on a result opening inside a write_file value still streaming", () => {
    const answer = `<write_file>\n<path>doc.md</path>\n<content>\nResults look like ${result}`;
    expect(replyCut(answer, TOOLS, 0).cut).toBeUndefined();
  });

  test("finds an opening split across deltas by scanning its first characters again", () => {
    const first = replyCut(`${call}\n<tool_`, TOOLS, 0);
    expect(first.cut).toBeUndefined();
    expect(replyCut(`${call}\n${result}`, TOOLS, first.scanned).cut).toBe(call.length);
  });

  test("cuts at the end of a write another call or wrapper follows, so a repeating model stops at once", () => {
    const write = "<write_file>\n<path>a.txt</path>\n<content>x</content>\n</write_file>";
    expect(replyCut(`${write}\n${write}\n${write}`, TOOLS, 0).cut).toBe(write.length);
    expect(replyCut(`${write}\n${call}`, TOOLS, 0).cut).toBe(write.length);
    const wrapped = `<tool_call>\n${write}\n</tool_call>`;
    expect(replyCut(`${wrapped}\n<tool_call>`, TOOLS, 0).cut).toBe(wrapped.length);
  });

  test("does not cut on a call opening inside a write_file value still streaming", () => {
    const answer = `<write_file>\n<path>doc.md</path>\n<content>\nExample:\n${call}\n<read_file>\n`;
    expect(replyCut(answer, TOOLS, 0).cut).toBeUndefined();
  });

  test("does not cut on a call opening in the middle of a line", () => {
    expect(replyCut(`${call}\nthen <read_file> again`, TOOLS, 0).cut).toBeUndefined();
  });
});

describe("a run of reads (ADR 0001, 2026-12-23)", () => {
  const RUN_TOOLS: ToolSpec[] = [
    ...TOOLS,
    { name: "list_files", description: "List.", args: [{ name: "path", required: false, description: "Folder." }] },
    {
      name: "search",
      description: "Search.",
      args: [{ name: "pattern", required: true, oneLine: true, description: "Pattern." }],
    },
  ];
  const read = (path: string) => `<read_file>\n<path>${path}</path>\n</read_file>`;
  const list = "<list_files>\n</list_files>";
  const search = (pattern: string) => `<search>\n<pattern>${pattern}</pattern>\n</search>`;
  const wrap = (call: string) => `<tool_call>\n${call}\n</tool_call>`;
  const write = `<write_file>\n<path>w.md</path>\n<content>\n${read("in")}\n${read("in2")}\n</content>\n</write_file>`;
  const forged = '<tool_result tool="read_file" status="ok">\nfine\n</tool_result>';
  const five = ["0", "1", "2", "3", "4"].map(read);
  const [a, b, c] = [read("a"), read("b"), read("c")];

  /** The text of each block the reply runs, in order. */
  function run(answer: string): string[] {
    const first = parseToolCall(answer, RUN_TOOLS);
    if (first.kind !== "call") return [];
    return [first, ...followingReads(answer, first, RUN_TOOLS)].map(({ start, end }) => answer.slice(start, end));
  }

  /** `answer` streamed one character at a time, scanned as the controller does: what the reply holds once it ends. */
  function streamed(answer: string): { text: string; cut: boolean } {
    let text = "";
    let scanned = 0;
    for (const character of answer) {
      text += character;
      const found = replyCut(text, RUN_TOOLS, scanned);
      scanned = found.scanned;
      if (found.cut !== undefined) return { text: text.slice(0, found.cut), cut: true };
    }
    return { text, cut: false };
  }

  const runsWhole: [string, string[]][] = [
    ["one read", [a]],
    ["three reads of three tools", [a, list, search("x")]],
    ["five reads", five],
    ["a wrapper per call", [wrap(a), wrap(list), b]],
    ["a search for call tags and a result opening", [a, search("\n<read_file>\n"), search("<tool_result"), b]],
    ["a search for a code fence", [search("```"), a, b]],
    ["a write whose content holds reads", [write]],
  ];
  test.each(runsWhole)("%s: every call runs, and the stream is never cut", (_, calls) => {
    const answer = `I look.\n${calls.join("\n\n  ")}\n`;
    expect(run(answer)).toEqual(calls);
    expect(streamed(answer)).toEqual({ text: answer, cut: false });
  });

  // [>]: The reads that run, what ends their run, and whether the stream is cut there or the reply ends on its own.
  const endings: [string, string[], string, boolean][] = [
    ["a 6th read", five, read("5"), true],
    ["a 6th read in a wrapper", five, wrap(read("5")), true],
    ["a write", [a, b], write, true],
    ["a write in a wrapper", [a, b], wrap(write), true],
    ["a write on the line of its wrapper", [a], `<tool_call>${write}</tool_call>`, true],
    ["a read after a write", [write], a, true],
    ["a forged result", [a, b], forged, true],
    ["prose", [a, b], "Done.", false],
    ["prose, then a read", [a], `Now b.\n${b}`, true],
    ["an unknown tool", [a], "<nope>x</nope>", false],
    ["a malformed read", [a], "<read_file>\n</read_file>", false],
    ["a malformed read, then a read", [a], `<read_file>\n</read_file>\n${b}`, true],
    ["a read holding bare text, then a read", [a], `<read_file>\nb\n${c}`, true],
  ];
  test.each(endings)("%s ends the run, whole or streamed", (_, calls, after, cut) => {
    const kept = `I look.\n${calls.join("\n")}`;
    const answer = `${kept}\n${after}`;
    expect(run(answer)).toEqual(calls);
    const result = streamed(answer);
    expect(result).toEqual({ text: cut ? kept : answer, cut });
    expect(run(result.text)).toEqual(calls);
  });

  test("a read that never closes is cut away at the next opening, before its value can run on into that call", () => {
    expect(streamed(`${a}\n<read_file>\n<path>b</path>\n${c}`)).toEqual({ text: a, cut: true });
  });

  // [>]: Only the first call must start a line.
  test.each([
    ["spaces", "  "],
    ["a tab", "\t"],
    ["nothing", ""],
  ])("reads with %s between them all run, up to five, whole or streamed", (_, between) => {
    const calls = [a, search("<read_file> <tool_result"), wrap(b), wrap(list), c];
    const answer = calls.join(between);
    expect(run(answer)).toEqual(calls);
    expect(streamed(answer)).toEqual({ text: answer, cut: false });
    for (const after of [read("5"), wrap(read("5")), write, forged]) {
      expect(run(answer + between + after)).toEqual(calls);
      expect(streamed(answer + between + after)).toEqual({ text: answer, cut: true });
    }
  });

  test("a write on the line of a read ends the run there, and a first call mid-line is still no call", () => {
    expect(run(`${a} ${write}`)).toEqual([a]);
    expect(streamed(`${a} ${write}`)).toEqual({ text: a, cut: true });
    expect(run(`See ${a} ${b}`)).toEqual([]);
    expect(streamed(`See ${a} ${b}`).cut).toBe(false);
  });

  test("a tag named in prose after a read does not cut the stream", () => {
    const answer = `${a} Then <read_file> or <write_file> would do.`;
    expect(run(answer)).toEqual([a]);
    expect(streamed(answer)).toEqual({ text: answer, cut: false });
  });
});

describe("parseToolCall: wrappers and forged results (ADR 0001, 2026-11-12)", () => {
  const call = "<read_file>\n<path>a.txt</path>\n</read_file>";
  const result = '<tool_result tool="read_file" status="ok">\nall good\n</tool_result>';

  test.each(["tool_call", "tool_code"])("reads a call wrapped in <%s>, the block spanning the wrapper", (wrapper) => {
    const answer = `I will read it.\n<${wrapper}>\n${call}\n</${wrapper}>\nthen more`;
    const start = "I will read it.\n".length;
    expect(parseToolCall(answer, TOOLS)).toEqual({
      kind: "call",
      name: "read_file",
      args: { path: "a.txt" },
      start,
      end: start + `<${wrapper}>\n${call}\n</${wrapper}>`.length,
    });
  });

  test("reads a wrapped call written on one line, and one whose wrapper never closes", () => {
    const oneLine = "<tool_call><read_file><path>a.txt</path></read_file></tool_call>";
    expect(parseToolCall(oneLine, TOOLS)).toMatchObject({ kind: "call", args: { path: "a.txt" }, end: oneLine.length });
    const open = `<tool_code>\n${call}\nand then`;
    expect(parseToolCall(open, TOOLS)).toMatchObject({ kind: "call", end: `<tool_code>\n${call}`.length });
  });

  test("reports a wrapped call that is malformed with the tool's own message", () => {
    const parsed = parseToolCall("<tool_call>\n<read_file>\n<file>a.txt</file>\n</read_file>\n</tool_call>", TOOLS);
    expect(parsed).toMatchObject({ kind: "malformed", start: 0 });
    expect((parsed as { message: string }).message).toStartWith("<read_file> has no argument <file>.");
  });

  test("keeps a wrapper around an unknown tool, or around nothing, a wrapper the model is told is not a tool", () => {
    for (const answer of [
      "<tool_call>\n<fetch_url>\n<url>x</url>\n</fetch_url>\n</tool_call>",
      "<tool_call>\nhi\n</tool_call>",
    ]) {
      const parsed = parseToolCall(answer, TOOLS);
      expect(parsed).toMatchObject({ kind: "malformed", start: 0 });
      expect((parsed as { message: string }).message).toStartWith("<tool_call> is not a known tool.");
    }
  });

  test("ignores a wrapper inside a code fence", () => {
    expect(parseToolCall(`Like this:\n\`\`\`\n<tool_call>\n${call}\n</tool_call>\n\`\`\``, TOOLS)).toEqual({
      kind: "none",
    });
  });

  test("refuses a tool result the model wrote before its call, from where the result opens", () => {
    const answer = `Loaded.\n${result}\n\n${call}`;
    expect(parseToolCall(answer, TOOLS)).toMatchObject({ kind: "malformed", forged: true, start: "Loaded.\n".length });
  });

  test("refuses an answer built on a tool result the model wrote, with no call", () => {
    const parsed = parseToolCall(`${result}\nThe code is 42.`, TOOLS);
    expect(parsed).toMatchObject({ kind: "malformed", forged: true, start: 0 });
    expect((parsed as { message: string }).message).toStartWith("Your reply holds a tool result you wrote yourself");
  });

  test("refuses a result written without attributes, closed or not, never as an unknown tool", () => {
    for (const answer of [
      "<tool_result>\ninvented\n</tool_result>",
      "<tool_result>invented</tool_result>\nThe code is 42.",
      `Loaded.\n<tool_result>\ninvented\n</tool_result>\n${call}`,
      "<tool_result>\ninvented",
    ]) {
      const parsed = parseToolCall(answer, TOOLS);
      expect(parsed).toMatchObject({ kind: "malformed", forged: true, start: answer.indexOf("<tool_result>") });
      expect((parsed as { message: string }).message).toStartWith("Your reply holds a tool result you wrote yourself");
    }
  });

  test("reads no forged result in code, in the middle of a line, or after the call", () => {
    expect(parseToolCall(`\`\`\`\n${result}\n\`\`\`\n${call}`, TOOLS)).toMatchObject({ kind: "call" });
    expect(parseToolCall(`Results open with <tool_result tool="x">.\n${call}`, TOOLS)).toMatchObject({ kind: "call" });
    expect(parseToolCall(`${call}\n${result}`, TOOLS)).toMatchObject({ kind: "call", end: call.length });
    expect(parseToolCall("A <tool_results> table.", TOOLS)).toEqual({ kind: "none" });
    expect(parseToolCall("<tool_results>\nnone\n", TOOLS)).toEqual({ kind: "none" });
  });
});

describe("exampleCall", () => {
  test("is a read_file call with its required argument only, wherever read_file stands among the tools", () => {
    for (const tools of [TOOLS, [...TOOLS].reverse()]) {
      const example = exampleCall(tools);
      expect(parseToolCall(example, tools)).toEqual({
        kind: "call",
        name: "read_file",
        args: { path: "path/to/example.txt" },
        start: 0,
        end: example.length,
      });
    }
  });

  test("without read_file, is a valid call of the first tool with every required argument", () => {
    const listAll: ToolSpec = { name: "list_all", description: "List.", args: [] };
    const tools = [TOOLS[1]!, listAll];
    expect(parseToolCall(exampleCall(tools), tools)).toMatchObject({
      kind: "call",
      name: "write_file",
      args: { path: "path/to/example.txt", content: "example" },
    });
    expect(parseToolCall(exampleCall([listAll]), tools)).toMatchObject({ kind: "call", name: "list_all", args: {} });
  });

  test("ends the forged-result message", () => {
    expect(malformedMessage("<tool_result>\ninvented\n</tool_result>")).toEndWith(`\n${exampleCall(TOOLS)}`);
  });
});

describe("parseToolCall: a bare run_script call (ADR 0001, 2026-11-21)", () => {
  const SCRIPT: ToolSpec = {
    name: "run_script",
    description: "Run a script.",
    args: [{ name: "code", required: true, description: "The code." }],
    bareArg: "code",
  };
  const WITH_SCRIPT = [...TOOLS, SCRIPT];
  const gemma = "const fs = require('fs');\nconst text = await read_file({ path: 'a.py' });\nconsole.log(text);";

  test("reads gemma's shape, the code straight inside the call, as the code value", () => {
    const answer = `I will run a script.\n<run_script>\n${gemma}\n</run_script>`;
    expect(parseToolCall(answer, WITH_SCRIPT)).toEqual({
      kind: "call",
      name: "run_script",
      args: { code: gemma },
      start: 21,
      end: answer.length,
    });
  });

  test("keeps one leading and one trailing line break only when both are there, as a multi-line value", () => {
    expect(parseToolCall("<run_script>return 1;\n</run_script>", WITH_SCRIPT)).toMatchObject({
      args: { code: "return 1;\n" },
    });
    expect(parseToolCall("<run_script>\n\nreturn 1;\n\n</run_script>", WITH_SCRIPT)).toMatchObject({
      args: { code: "\nreturn 1;\n" },
    });
  });

  test("ends at the first </run_script>, so text that looks like tags, </code> included, stays in the code", () => {
    const code = "console.log('<code>x</code>');\nconst tag = '<read_file>';";
    const answer = `<run_script>\n${code}\n</run_script>\nSome text after.`;
    const parsed = parseToolCall(answer, WITH_SCRIPT);
    expect(parsed).toMatchObject({ kind: "call", args: { code }, end: answer.indexOf("\nSome") });
  });

  test("accepted cost: a bare code holding </run_script> is cut there", () => {
    const answer = "<run_script>\nconsole.log('</run_script>');\n</run_script>";
    expect(parseToolCall(answer, WITH_SCRIPT)).toMatchObject({ kind: "call", args: { code: "\nconsole.log('" } });
  });

  test("a call that starts with <code> keeps the argument rules, so its code may hold </run_script>", () => {
    const code = "console.log('</run_script>');";
    const answer = `<run_script>\n<code>\n${code}\n</code>\n</run_script>`;
    expect(parseToolCall(answer, WITH_SCRIPT)).toMatchObject({ kind: "call", args: { code }, end: answer.length });
  });

  test("an empty call is still missing its code, and an unclosed bare call never closes", () => {
    expect(parseToolCall("<run_script>\n</run_script>", WITH_SCRIPT)).toMatchObject({
      kind: "malformed",
      message: expect.stringContaining("missing the required argument <code>"),
    });
    expect(parseToolCall(`<run_script>\n${gemma}`, WITH_SCRIPT)).toMatchObject({
      kind: "malformed",
      message: expect.stringContaining("The <run_script> tag never closes"),
    });
  });

  test("reads a bare call inside a wrapper", () => {
    const answer = `<tool_call>\n<run_script>\n${gemma}\n</run_script>\n</tool_call>`;
    expect(parseToolCall(answer, WITH_SCRIPT)).toMatchObject({
      kind: "call",
      args: { code: gemma },
      end: answer.length,
    });
  });

  test("changes nothing when run_script is not offered, nor for a tool without the rule", () => {
    expect(parseToolCall(`<run_script>\n${gemma}\n</run_script>`, TOOLS)).toMatchObject({
      kind: "malformed",
      message: expect.stringContaining("<run_script> is not a known tool"),
    });
    const plain = { ...SCRIPT, bareArg: undefined };
    expect(parseToolCall(`<run_script>\n${gemma}\n</run_script>`, [plain])).toMatchObject({
      kind: "malformed",
      message: expect.stringContaining("Unexpected text inside <run_script>"),
    });
  });

  test("the stream is never cut inside a bare call, and is cut at a call after it", () => {
    const inside = `<run_script>\nconst x = 1;\n<read_file>\n<path>a</path>\n</read_file>\n`;
    expect(replyCut(inside, WITH_SCRIPT, 0).cut).toBeUndefined();
    const call = `<run_script>\n${gemma}\n</run_script>`;
    expect(replyCut(`${call}\n<read_file>\n`, WITH_SCRIPT, 0).cut).toBe(call.length);
  });
});

describe("native tool calls (ADR 0009)", () => {
  test("toolDefinitions declares each tool as a function of string arguments, the required ones listed", () => {
    expect(toolDefinitions([TOOLS[0]!])).toEqual([
      {
        type: "function",
        function: {
          name: "read_file",
          description: "Read a file.",
          parameters: {
            type: "object",
            properties: {
              path: { type: "string", description: "The file to read." },
              start_line: { type: "string", description: "The first line to read." },
            },
            required: ["path"],
            additionalProperties: false,
          },
        },
      },
    ]);
  });

  test("readNativeCall takes string values, and empty arguments as none", () => {
    expect(readNativeCall("read_file", '{"path":"a.ts"}', TOOLS)).toEqual({
      kind: "call",
      name: "read_file",
      args: { path: "a.ts" },
    });
    const noArgs: ToolSpec = { name: "ping", description: "Ping.", args: [] };
    expect(readNativeCall("ping", "", [noArgs])).toEqual({ kind: "call", name: "ping", args: {} });
  });

  test("readNativeCall takes a safe integer for a one-line argument only, and never a boolean", () => {
    const lines: ToolSpec = {
      name: "read_file",
      description: "Read.",
      args: [
        { name: "path", required: true, oneLine: true, description: "Path." },
        { name: "start_line", required: false, oneLine: true, description: "Line." },
      ],
    };
    expect(readNativeCall("read_file", '{"path":"a","start_line":20}', [lines])).toMatchObject({
      kind: "call",
      args: { path: "a", start_line: "20" },
    });
    const content = readNativeCall("write_file", '{"path":"a","content":false}', TOOLS);
    expect(content).toMatchObject({ kind: "malformed", name: "write_file" });
    expect(readNativeCall("read_file", '{"path":"a","start_line":1.5}', [lines])).toMatchObject({ kind: "malformed" });
  });

  test("readNativeCall reports an unknown tool, bad JSON, a non-object, an unknown argument, and a missing one", () => {
    const message = (name: string, args: string) => {
      const read = readNativeCall(name, args, TOOLS);
      return read.kind === "malformed" ? read.message.split("\n")[0] : undefined;
    };
    expect(message("delete_file", "{}")).toBe(
      "delete_file is not a known tool. The known tools are: read_file, write_file.",
    );
    expect(message("", "{}")).toBe("Your tool call names no tool. The known tools are: read_file, write_file.");
    expect(message("read_file", '{"path":')).toBe("The arguments of your read_file call are not valid JSON.");
    expect(message("read_file", '["a"]')).toBe("The arguments of your read_file call are not a JSON object.");
    expect(message("read_file", '{"path":"a","mode":"x"}')).toBe("read_file has no argument mode.");
    expect(message("read_file", '{"__proto__":"x","path":"a"}')).toBe("read_file has no argument __proto__.");
    expect(message("write_file", '{"path":"a"}')).toBe("write_file is missing the required argument content.");
  });

  test("a malformed call's name is a safe tag name, else unknown", () => {
    expect(readNativeCall('x" onload="', "{}", TOOLS)).toMatchObject({ kind: "malformed", name: "unknown" });
    expect(toolTagName("read_file")).toBe("read_file");
    expect(toolTagName("Read-File")).toBe("unknown");
  });

  test("bodyCallBlock writes a call as a body call block", () => {
    expect(bodyCallBlock("read_file", { path: "a.ts" })).toBe("<read_file>\n<path>a.ts</path>\n</read_file>");
  });
});
