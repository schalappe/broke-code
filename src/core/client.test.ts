import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { brotliCompressSync, deflateSync, gzipSync } from "node:zlib";
import {
  buildChatRequest,
  type ChatMessage,
  type ChatOutcome,
  collectReply,
  cutRedacted,
  lateReasoning,
  listModels,
  MODEL_LIST_MAX_BYTES,
  type ModelListing,
  type ProviderAccess,
  streamChat,
} from "./client";
import { REPLY_MAX_LENGTH } from "./protocol";
import type { ProviderError } from "./providerError";
import { ProviderSupport } from "./providerSupport";
import { RATE_LIMIT_MAX_WAIT_MS } from "./rateLimit";
import { toolDefinitions } from "./toolCalls";
import { READ_TOOLS } from "./tools";
import { vllmOpening, vllmPlainStream, vllmReasoningRest } from "./vllmFixture";

type Handler = (request: Request) => Response | Promise<Response>;

// One local server; each test routes by its own path prefix.
const routes = new Map<string, Handler>();
// [&]: Bun invalidates a Request after its response is sent -> snapshot what tests inspect.
type Received = { path: string; headers: Headers; body: string };
const received = new Map<string, Received>();
let server: ReturnType<typeof Bun.serve>;

beforeAll(() => {
  server = Bun.serve({
    port: 0,
    async fetch(request) {
      const path = new URL(request.url).pathname;
      const prefix = path.split("/")[1] ?? "";
      received.set(prefix, { path, headers: new Headers(request.headers), body: await request.text() });
      const handler = routes.get(prefix);
      return handler ? handler(request) : new Response("no route", { status: 599 });
    },
  });
});

afterAll(() => server.stop(true));

function routed(prefix: string, handler: Handler, apiKey?: string): ProviderAccess {
  routes.set(prefix, handler);
  return { provider: { name: `P-${prefix}`, baseUrl: `http://localhost:${server.port}/${prefix}/v1` }, apiKey };
}

// Port 1 on loopback: nothing listens -> connection refused.
const refused: ProviderAccess = { provider: { name: "Down", baseUrl: "http://127.0.0.1:1/v1" }, apiKey: undefined };

function sse(chunks: string[]): Response {
  const encoder = new TextEncoder();
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(encoder.encode(chunk));
      controller.close();
    },
  });
  return new Response(body, { headers: { "content-type": "text/event-stream" } });
}

/** Raw TCP server: writes `head` + one chunk of a chunked body, then closes without the final chunk. */
function truncatedServer(head: string, chunk: string) {
  return Bun.listen({
    hostname: "127.0.0.1",
    port: 0,
    socket: {
      data(socket) {
        socket.write(
          `${head}\r\nTransfer-Encoding: chunked\r\n\r\n${Buffer.byteLength(chunk).toString(16)}\r\n${chunk}\r\n`,
        );
        setTimeout(() => socket.end(), 20);
      },
    },
  });
}

/** Body that never ends: `first`, then `filler` forever. Proves caps are enforced while reading, not after. */
function endless(first: string, filler: string, init?: ResponseInit): Response {
  const encoder = new TextEncoder();
  const head = encoder.encode(first);
  const rest = encoder.encode(filler);
  let sentHead = false;
  const body = new ReadableStream<Uint8Array>({
    pull(controller) {
      controller.enqueue(sentHead ? rest : head);
      sentHead = true;
    },
  });
  return new Response(body, init);
}

function event(payload: unknown): string {
  return `data: ${JSON.stringify(payload)}\n\n`;
}

function delta(content: string, finishReason: string | null = null): string {
  return `data: ${JSON.stringify({ choices: [{ index: 0, delta: { content }, finish_reason: finishReason }] })}\n\n`;
}

/** Reasoning delta as Ollama (`reasoning`) or vLLM-style servers (`reasoning_content`) send it. */
function reasoningDelta(text: string, field: "reasoning" | "reasoning_content" = "reasoning"): string {
  return event({ choices: [{ index: 0, delta: { content: "", [field]: text }, finish_reason: null }] });
}

/**
 * A 400 to the usage field whose body ends only once the client has checked the field after the headers. Another
 * request then proves the field (`accepts`) before the body's last byte leaves, so only the client's check after reading
 * the body can see the proof. `onRequest` runs for each request the server receives.
 */
function fieldProvedWhileBodyArrives(message: string, onRequest: () => void = () => {}) {
  let release = () => {};
  // [>]: `openStream` reads the field before the request, then right after the headers; that second read releases.
  class Support extends ProviderSupport {
    private reads = 0;
    override usageField(provider: ProviderAccess["provider"], model: string) {
      const known = super.usageField(provider, model);
      if (++this.reads === 2) {
        queueMicrotask(() => {
          this.usageFieldAccepted(provider, model);
          release();
        });
      }
      return known;
    }
  }
  const handler: Handler = () => {
    onRequest();
    const encoder = new TextEncoder();
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(encoder.encode(`{"error":{"message":${JSON.stringify(message)}}`));
        release = () => {
          controller.enqueue(encoder.encode("}"));
          controller.close();
        };
      },
    });
    return new Response(body, { status: 400, headers: { "content-type": "application/json" } });
  };
  return { support: new Support(), handler };
}

describe("buildChatRequest", () => {
  const access: ProviderAccess = {
    provider: { name: "Ollama", baseUrl: "http://localhost:11434/v1" },
    apiKey: undefined,
  };
  const messages = [{ role: "user" as const, content: "Hi" }];

  test("posts to /chat/completions with stream true, the usage request, the model, the messages, and no tools key", () => {
    const request = buildChatRequest(access, "qwen3.8:27b", messages, true);
    expect(request.url).toBe("http://localhost:11434/v1/chat/completions");
    expect(request.method).toBe("POST");
    const body = JSON.parse(String(request.body));
    expect(body).toEqual({
      model: "qwen3.8:27b",
      messages: [{ role: "user", content: "Hi" }],
      stream: true,
      stream_options: { include_usage: true },
    });
    expect("tools" in body).toBe(false);
  });

  test("leaves the usage request out when asked to", () => {
    const body = JSON.parse(String(buildChatRequest(access, "m", messages, false).body));
    expect(body).toEqual({ model: "m", messages: [{ role: "user", content: "Hi" }], stream: true });
  });

  test("adds reasoning_effort only when one is picked", () => {
    const picked = JSON.parse(String(buildChatRequest(access, "m", messages, false, "low").body));
    expect(picked.reasoning_effort).toBe("low");
    const unpicked = JSON.parse(String(buildChatRequest(access, "m", messages, false, undefined).body));
    expect(unpicked).not.toHaveProperty("reasoning_effort");
  });

  test("passes a system message through first, still with no tools key", () => {
    const withSystem = [{ role: "system" as const, content: "You are a coding agent." }, ...messages];
    const body = JSON.parse(String(buildChatRequest(access, "m", withSystem, true).body));
    expect(body.messages).toEqual([
      { role: "system", content: "You are a coding agent." },
      { role: "user", content: "Hi" },
    ]);
    expect("tools" in body).toBe(false);
  });

  test("sends no Authorization header without a key, and a bearer header with one", () => {
    const withoutKey = new Headers(buildChatRequest(access, "m", messages, true).headers);
    expect(withoutKey.has("authorization")).toBe(false);
    const withEmptyKey = new Headers(buildChatRequest({ ...access, apiKey: "" }, "m", messages, true).headers);
    expect(withEmptyKey.has("authorization")).toBe(false);
    const withKey = new Headers(buildChatRequest({ ...access, apiKey: "sk-1" }, "m", messages, true).headers);
    expect(withKey.get("authorization")).toBe("Bearer sk-1");
  });
});

describe("listModels", () => {
  test("returns the model ids of GET /models", async () => {
    const access = routed("models-ok", () =>
      Response.json({ object: "list", data: [{ id: "qwen3.8:27b" }, { id: "gemma4:26b-a4b-it-qat" }] }),
    );
    expect(await listModels(access)).toEqual({ ok: true, models: ["qwen3.8:27b", "gemma4:26b-a4b-it-qat"] });
    expect(received.get("models-ok")!.path).toBe("/models-ok/v1/models");
    expect(received.get("models-ok")!.headers.has("authorization")).toBe(false);
  });

  test("sends the stored key as a bearer token", async () => {
    const access = routed("models-key", () => Response.json({ data: [] }), "sk-secret");
    await listModels(access);
    expect(received.get("models-key")!.headers.get("authorization")).toBe("Bearer sk-secret");
  });

  test("classifies connection refused as unreachable, with the base URL and the cause", async () => {
    const result = await listModels(refused);
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error).toMatchObject({ kind: "unreachable", provider: "Down", baseUrl: "http://127.0.0.1:1/v1" });
    if (result.error.kind === "unreachable") expect(result.error.cause.length).toBeGreaterThan(0);
  });

  test("classifies 401 and 403 as an invalid key", async () => {
    const unauthorized = routed("models-401", () => new Response("nope", { status: 401 }));
    expect(await listModels(unauthorized)).toEqual({
      ok: false,
      error: { kind: "invalidKey", provider: "P-models-401", status: 401 },
    });
    const forbidden = routed("models-403", () => new Response("nope", { status: 403 }));
    expect(await listModels(forbidden)).toEqual({
      ok: false,
      error: { kind: "invalidKey", provider: "P-models-403", status: 403 },
    });
  });

  test("classifies a 500 with an OpenAI error body as rejected, with error.message", async () => {
    const access = routed("models-500json", () =>
      Response.json({ error: { message: "model 'nope' not found", type: "not_found_error" } }, { status: 500 }),
    );
    expect(await listModels(access)).toEqual({
      ok: false,
      error: { kind: "rejected", provider: "P-models-500json", status: 500, detail: "model 'nope' not found" },
    });
  });

  test("classifies a 500 with a text body as rejected, with the body truncated", async () => {
    const access = routed("models-500text", () => new Response(`Internal error ${"x".repeat(2000)}`, { status: 500 }));
    const result = await listModels(access);
    expect(result.ok).toBe(false);
    if (result.ok || result.error.kind !== "rejected") throw new Error("expected rejected");
    expect(result.error.status).toBe(500);
    expect(result.error.detail.startsWith("Internal error xxx")).toBe(true);
    expect(result.error.detail.length).toBeLessThanOrEqual(501);
    expect(result.error.detail.endsWith("…")).toBe(true);
  });

  test("reports a model list whose body download fails as cut off with the cause, not as an invalid response", async () => {
    const listener = truncatedServer("HTTP/1.1 200 OK\r\nContent-Type: application/json", '{"data":[{"id":"qw');
    try {
      const result = await listModels({
        provider: { name: "Half", baseUrl: `http://127.0.0.1:${listener.port}/v1` },
        apiKey: undefined,
      });
      if (result.ok || result.error.kind !== "cutOff")
        throw new Error(`expected cutOff, got ${JSON.stringify(result)}`);
      expect(result.error).toMatchObject({ provider: "Half", reason: "listDropped" });
      expect(result.error.cause?.length).toBeGreaterThan(0);
    } finally {
      listener.stop(true);
    }
  });

  test("keeps the HTTP classification when an error body cannot be read, and says so with the cause", async () => {
    const rejected = truncatedServer("HTTP/1.1 500 Internal Server Error\r\nContent-Type: text/plain", "Internal err");
    const unauthorized = truncatedServer("HTTP/1.1 401 Unauthorized\r\nContent-Type: text/plain", "Unauth");
    try {
      const result = await listModels({
        provider: { name: "Half", baseUrl: `http://127.0.0.1:${rejected.port}/v1` },
        apiKey: undefined,
      });
      if (result.ok || result.error.kind !== "rejected")
        throw new Error(`expected rejected, got ${JSON.stringify(result)}`);
      expect(result.error).toMatchObject({ provider: "Half", status: 500, detail: "" });
      expect(result.error.bodyReadError?.length).toBeGreaterThan(0);

      expect(
        await listModels({
          provider: { name: "Key", baseUrl: `http://127.0.0.1:${unauthorized.port}/v1` },
          apiKey: "k",
        }),
      ).toEqual({
        ok: false,
        error: { kind: "invalidKey", provider: "Key", status: 401 },
      });
    } finally {
      rejected.stop(true);
      unauthorized.stop(true);
    }
  });

  test("reports a model list with an empty id as an invalid response", async () => {
    const access = routed("models-empty-id", () => Response.json({ data: [{ id: "qwen3.8:27b" }, { id: "" }] }));
    expect(await listModels(access)).toMatchObject({
      ok: false,
      error: { kind: "invalidResponse", provider: "P-models-empty-id" },
    });
  });

  test("does not follow a redirect, and reports it with its target", async () => {
    const target = routed("models-redirect-target", () => Response.json({ data: [{ id: "m" }] }));
    received.delete("models-redirect-target");
    const access = routed(
      "models-redirect",
      () => Response.redirect(`${target.provider.baseUrl}/models`, 302),
      "sk-secret",
    );
    expect(await listModels(access)).toEqual({
      ok: false,
      error: {
        kind: "redirected",
        provider: "P-models-redirect",
        status: 302,
        location: `${target.provider.baseUrl}/models`,
      },
    });
    expect(received.has("models-redirect-target")).toBe(false);
  });

  test("cancels a model list larger than the cap and reports it as too large", async () => {
    const access = routed("models-endless", () => endless('{"data":[', '{"id":"m"},'.repeat(10_000)));
    expect(await listModels(access)).toEqual({
      ok: false,
      error: { kind: "cutOff", provider: "P-models-endless", reason: "listTooLarge" },
    });
    expect(MODEL_LIST_MAX_BYTES).toBeGreaterThan(1024 * 1024);
  });

  test("reads only the start of an endless error body, and keeps the HTTP classification", async () => {
    const access = routed("models-500-endless", () =>
      endless("Internal error ", "x".repeat(64 * 1024), { status: 500 }),
    );
    const result = await listModels(access);
    if (result.ok || result.error.kind !== "rejected")
      throw new Error(`expected rejected, got ${JSON.stringify(result)}`);
    expect(result.error.status).toBe(500);
    expect(result.error.detail.startsWith("Internal error xxx")).toBe(true);
  });

  test("reports a 2xx body that is not a model list as an invalid response", async () => {
    const access = routed("models-html", () => new Response("<html>Ollama is running</html>", { status: 200 }));
    const result = await listModels(access);
    expect(result).toMatchObject({ ok: false, error: { kind: "invalidResponse", provider: "P-models-html" } });
  });
});

describe("streamChat", () => {
  const messages = [{ role: "user" as const, content: "Hi" }];

  async function run(access: ProviderAccess, signal?: AbortSignal, rawContent?: true) {
    const parts: string[] = [];
    const reasoningParts: string[] = [];
    const outcome = await streamChat(access, {
      model: "m",
      messages,
      signal: signal ?? new AbortController().signal,
      support: new ProviderSupport(),
      onContent: (text) => parts.push(text),
      onReasoning: (text) => reasoningParts.push(text),
      ...(rawContent ? { rawContent } : {}),
    });
    return { outcome, text: parts.join(""), reasoning: reasoningParts.join("") };
  }

  test("streams delta.content as the answer and delta.reasoning as the reasoning, until [DONE]", async () => {
    const access = routed("chat-ok", () =>
      sse([
        `data: ${JSON.stringify({ choices: [{ delta: { role: "assistant", content: "", reasoning: "Plan." } }] })}\n\n`,
        delta("Hel"),
        delta("lo **world**"),
        delta("", "stop"),
        "data: [DONE]\n\n",
      ]),
    );
    expect(await run(access)).toEqual({ outcome: { status: "done" }, text: "Hello **world**", reasoning: "Plan." });
    const body = JSON.parse(received.get("chat-ok")!.body);
    expect(body.stream).toBe(true);
    expect("tools" in body).toBe(false);
  });

  test("splits delta.reasoning, delta.reasoning_content, and a leading <think> block into the same reasoning and answer", async () => {
    const shapes: Record<string, string[]> = {
      reasoning: [reasoningDelta("Plan "), reasoningDelta("the reply."), delta("Hello"), delta(" **world**")],
      reasoningContent: [
        reasoningDelta("Plan ", "reasoning_content"),
        reasoningDelta("the reply.", "reasoning_content"),
        delta("\n\nHello **world**"),
      ],
      thinkTag: [delta("<think>Plan "), delta("the reply.</think>\n\nHello"), delta(" **world**")],
    };
    for (const [shape, chunks] of Object.entries(shapes)) {
      const access = routed(`chat-shape-${shape}`, () => sse([...chunks, delta("", "stop"), "data: [DONE]\n\n"]));
      expect({ shape, ...(await run(access)) }).toEqual({
        shape,
        outcome: { status: "done" },
        reasoning: "Plan the reply.",
        text: "Hello **world**",
      });
    }
  });

  test("recognizes <think> and </think> split across deltas, after leading whitespace", async () => {
    const access = routed("chat-split-tag", () =>
      sse([
        delta("\n <thi"),
        delta("nk>\nPlan"),
        delta(" the reply.\n</th"),
        delta("ink>"),
        delta("\n\nHel"),
        delta("lo"),
        delta("", "stop"),
      ]),
    );
    expect(await run(access)).toEqual({ outcome: { status: "done" }, reasoning: "\nPlan the reply.\n", text: "Hello" });
  });

  test("starts the answer at its first non-blank line, keeping that line's indentation", async () => {
    const access = routed("chat-blank-lines", () =>
      sse([delta("<think>Plan</think>\n \n"), delta("    indented code\nnext"), delta("", "stop")]),
    );
    expect(await run(access)).toEqual({
      outcome: { status: "done" },
      reasoning: "Plan",
      text: "    indented code\nnext",
    });
    const plain = routed("chat-blank-lines-plain", () => sse([delta("\n\n"), delta("Hi"), delta("", "stop")]));
    expect(await run(plain)).toEqual({ outcome: { status: "done" }, reasoning: "", text: "Hi" });
    const blank = routed("chat-blank-only", () => sse([delta("\n\n "), delta("", "stop")]));
    expect(await run(blank)).toEqual({ outcome: { status: "done" }, reasoning: "", text: "" });
  });

  test("keeps a <think> tag that comes after answer text in the answer", async () => {
    const access = routed("chat-late-tag", () =>
      sse([delta("Use the "), delta("<think>"), delta(" tag.</think> Done"), delta("", "stop")]),
    );
    expect(await run(access)).toEqual({
      outcome: { status: "done" },
      reasoning: "",
      text: "Use the <think> tag.</think> Done",
    });
  });

  test("with rawContent, passes the content on as streamed and only a reasoning field to onReasoning", async () => {
    const chunks = [
      reasoningDelta("Plan.", "reasoning_content"),
      delta("\n\n    <thi"),
      delta("nk>\n    x\n    </th"),
      delta("ink>\n<think>y</think>"),
      delta("", "stop"),
    ];
    const raw = routed("chat-raw", () => sse(chunks));
    expect(await run(raw, undefined, true)).toEqual({
      outcome: { status: "done" },
      reasoning: "Plan.",
      text: "\n\n    <think>\n    x\n    </think>\n<think>y</think>",
    });
    // [>]: The same stream without the option, as the chat reads it: the indented block is taken for reasoning.
    const split = routed("chat-raw-default", () => sse(chunks));
    expect(await run(split)).toEqual({
      outcome: { status: "done" },
      reasoning: "Plan.\n    x\n    ",
      text: "<think>y</think>",
    });
  });

  test("keeps text that only starts like <think> in the answer", async () => {
    const access = routed("chat-not-tag", () => sse([delta("<thi"), delta("nking> is not a tag"), delta("", "stop")]));
    expect(await run(access)).toEqual({ outcome: { status: "done" }, reasoning: "", text: "<thinking> is not a tag" });
    const short = routed("chat-short-tag", () => sse([delta("<th"), delta("", "stop")]));
    expect(await run(short)).toEqual({ outcome: { status: "done" }, reasoning: "", text: "<th" });
  });

  test("passes answer text on as soon as it cannot start a <think> tag", async () => {
    // [>]: The stream sends its end only after the first answer text reaches onContent; holding it back would hang.
    let release: () => void = () => {};
    const released = new Promise<void>((resolve) => (release = resolve));
    const access = routed("chat-no-holdback", () => {
      const encoder = new TextEncoder();
      const body = new ReadableStream<Uint8Array>({
        async start(stream) {
          stream.enqueue(encoder.encode(delta("Hi")));
          await released;
          stream.enqueue(encoder.encode(delta(" there", "stop")));
          stream.close();
        },
      });
      return new Response(body, { headers: { "content-type": "text/event-stream" } });
    });
    const parts: string[] = [];
    const outcome = await streamChat(access, {
      model: "m",
      messages,
      signal: new AbortController().signal,
      support: new ProviderSupport(),
      onContent: (text) => {
        parts.push(text);
        release();
      },
      onReasoning: () => {},
    });
    expect(outcome).toEqual({ status: "done" });
    expect(parts).toEqual(["Hi", " there"]);
  });

  test("passes reasoning on as each delta arrives, holding back only a possible </think> start", async () => {
    const access = routed("chat-reasoning-pieces", () =>
      sse([delta("<think>Plan"), delta(" more <"), delta("/thi"), delta("nk>Done"), delta("", "stop")]),
    );
    const reasoning: string[] = [];
    const answer: string[] = [];
    const outcome = await streamChat(access, {
      model: "m",
      messages,
      signal: new AbortController().signal,
      support: new ProviderSupport(),
      onContent: (text) => answer.push(text),
      onReasoning: (text) => reasoning.push(text),
    });
    expect({ outcome, reasoning, answer }).toEqual({
      outcome: { status: "done" },
      reasoning: ["Plan", " more "],
      answer: ["Done"],
    });
  });

  test("leaves a <think> block that never closes in the reasoning, with an empty answer", async () => {
    const access = routed("chat-unclosed", () => sse([delta("<think>Plan the"), delta(" reply</thi")]));
    expect(await run(access)).toEqual({
      outcome: { status: "failed", error: { kind: "cutOff", provider: "P-chat-unclosed", reason: "ended" } },
      reasoning: "Plan the reply</thi",
      text: "",
    });
  });

  test("puts both a reasoning field and a leading <think> block into the reasoning", async () => {
    const access = routed("chat-both", () =>
      sse([reasoningDelta("First. "), delta("<think>Second.</think>Answer"), delta("", "stop")]),
    );
    expect(await run(access)).toEqual({ outcome: { status: "done" }, reasoning: "First. Second.", text: "Answer" });
  });

  /** Each callback's pieces, in order, for a stream of `events`. */
  async function pieces(prefix: string, events: string[]) {
    const access = routed(prefix, () => sse(events));
    const reasoning: string[] = [];
    const answer: string[] = [];
    const outcome = await streamChat(access, {
      model: "m",
      messages,
      signal: new AbortController().signal,
      support: new ProviderSupport(),
      onContent: (text) => answer.push(text),
      onReasoning: (text) => reasoning.push(text),
    });
    return { outcome, reasoning, answer };
  }

  test("replays a vLLM reasoning stream: reasoning_content without content, extra keys, usage details", async () => {
    expect(await pieces("chat-vllm-reasoning", [vllmOpening, ...vllmReasoningRest])).toEqual({
      outcome: { status: "done", usage: { prompt: 12, completion: 32 } },
      reasoning: ["The user greets me.", " Reply politely."],
      answer: ["Hello!", " How can I help?"],
    });
  });

  test("replays a vLLM stream without reasoning: onReasoning never called, whole answer kept", async () => {
    expect(await pieces("chat-vllm-plain", vllmPlainStream)).toEqual({
      outcome: { status: "done", usage: { prompt: 12, completion: 20 } },
      reasoning: [],
      answer: ["Hello!", " How can I help?"],
    });
  });

  test("accepts a stream that ends after a finish_reason without [DONE]", async () => {
    const access = routed("chat-finish", () => sse([delta("Hi"), delta("", "stop")]));
    expect(await run(access)).toEqual({ outcome: { status: "done" }, text: "Hi", reasoning: "" });
  });

  test("marks a reply the content filter ended as filtered, and collectReply carries it", async () => {
    const events = [delta("# Partial"), delta("", "content_filter"), "data: [DONE]\n\n"];
    const access = routed("chat-filtered", () => sse(events));
    expect(await run(access)).toEqual({
      outcome: { status: "done", filtered: true },
      text: "# Partial",
      reasoning: "",
    });
    const collected = await collectReply(
      streamChat,
      access,
      { model: "m", messages, signal: new AbortController().signal, support: new ProviderSupport() },
      { t: (message) => message },
    );
    expect(collected).toEqual({ kind: "reply", text: "# Partial", filtered: true });
  });

  test("classifies a stream that ends before completion as cut off, keeping the partial text", async () => {
    const access = routed("chat-eof", () => sse([delta("Partial ")]));
    const { outcome, text } = await run(access);
    expect(text).toBe("Partial ");
    expect(outcome).toEqual({ status: "failed", error: { kind: "cutOff", provider: "P-chat-eof", reason: "ended" } });
  });

  test("classifies a malformed chunk mid-reply as cut off", async () => {
    const access = routed("chat-malformed", () => sse([delta("Partial "), "data: {not json\n\n", delta("never")]));
    const { outcome, text } = await run(access);
    expect(text).toBe("Partial ");
    expect(outcome).toMatchObject({ status: "failed", error: { kind: "cutOff", reason: "malformed" } });
  });

  test("classifies an error event mid-reply as cut off, with the provider's message", async () => {
    const access = routed("chat-error-event", () =>
      sse([delta("Partial "), `data: ${JSON.stringify({ error: { message: "out of memory" } })}\n\n`]),
    );
    const { outcome } = await run(access);
    expect(outcome).toEqual({
      status: "failed",
      error: { kind: "cutOff", provider: "P-chat-error-event", reason: "providerError", cause: "out of memory" },
    });
  });

  test("classifies a dropped connection mid-reply as cut off", async () => {
    const listener = truncatedServer("HTTP/1.1 200 OK\r\nContent-Type: text/event-stream", delta("Partial "));
    try {
      const access: ProviderAccess = {
        provider: { name: "Dropper", baseUrl: `http://127.0.0.1:${listener.port}/v1` },
        apiKey: undefined,
      };
      const { outcome, text } = await run(access);
      expect(text).toBe("Partial ");
      expect(outcome).toMatchObject({
        status: "failed",
        error: { kind: "cutOff", provider: "Dropper", reason: "dropped" },
      });
    } finally {
      listener.stop(true);
    }
  });

  test("classifies a delta.content of the wrong type as a malformed chunk, not success", async () => {
    const access = routed("chat-content-number", () =>
      sse([delta("Partial "), event({ choices: [{ delta: { content: 42 } }] }), "data: [DONE]\n\n"]),
    );
    const { outcome, text } = await run(access);
    expect(text).toBe("Partial ");
    expect(outcome).toMatchObject({ status: "failed", error: { kind: "cutOff", reason: "malformed" } });
  });

  test("classifies wrong types in choices, delta, or finish_reason as malformed", async () => {
    const malformed = [
      { choices: "nope" },
      { choices: [42] },
      { choices: [{ delta: "text" }] },
      { choices: [{ delta: {}, finish_reason: 1 }] },
      { choices: [{ delta: { reasoning: 42 } }] },
      { choices: [{ delta: { reasoning_content: {} } }] },
    ];
    for (const [index, payload] of malformed.entries()) {
      const access = routed(`chat-malformed-${index}`, () => sse([event(payload), "data: [DONE]\n\n"]));
      expect((await run(access)).outcome).toMatchObject({
        status: "failed",
        error: { kind: "cutOff", reason: "malformed" },
      });
    }
  });

  test("accepts null content, role-only, usage-only, and empty-choices chunks, and routes a reasoning-only chunk", async () => {
    const access = routed("chat-metadata", () =>
      sse([
        event({ choices: [{ delta: { role: "assistant" } }] }),
        event({ choices: [{ delta: { content: null, reasoning: "hmm" } }] }),
        event({ choices: [{ index: 0, delta: { content: "Hi" }, finish_reason: null }] }),
        event({ choices: [{ delta: {}, finish_reason: "stop" }] }),
        event({ choices: [], usage: { prompt_tokens: 3, completion_tokens: 1 } }),
        event({ id: "chatcmpl-1", object: "chat.completion.chunk", error: null }),
        "data: [DONE]\n\n",
      ]),
    );
    expect(await run(access)).toEqual({
      outcome: { status: "done", usage: { prompt: 3, completion: 1 } },
      text: "Hi",
      reasoning: "hmm",
    });
  });

  test("reads the usage of a chunk with choices, the last valid one winning", async () => {
    const access = routed("usage-choices", () =>
      sse([
        event({ choices: [{ delta: { content: "Hi" } }], usage: { prompt_tokens: 5, completion_tokens: 1 } }),
        event({ choices: [{ delta: { content: "!" } }], usage: { prompt_tokens: 5, completion_tokens: 2 } }),
        delta("", "stop"),
        "data: [DONE]\n\n",
      ]),
    );
    expect(await run(access)).toEqual({
      outcome: { status: "done", usage: { prompt: 5, completion: 2 } },
      text: "Hi!",
      reasoning: "",
    });
  });

  test("ignores a usage of another shape and completes the reply with its text", async () => {
    const invalid = [
      null,
      "12",
      { prompt_tokens: "5", completion_tokens: 1 },
      { prompt_tokens: 5, completion_tokens: -1 },
      { prompt_tokens: 5 },
      { prompt_tokens: 1.5, completion_tokens: 1 },
    ];
    for (const [index, usage] of invalid.entries()) {
      const access = routed(`usage-invalid-${index}`, () =>
        sse([delta("Hi", "stop"), event({ choices: [], usage }), "data: [DONE]\n\n"]),
      );
      expect(await run(access)).toEqual({ outcome: { status: "done" }, text: "Hi", reasoning: "" });
    }
  });

  test("keeps a valid usage when an invalid one follows it", async () => {
    const access = routed("usage-valid-then-invalid", () =>
      sse([
        event({ choices: [{ delta: { content: "Hi" } }], usage: { prompt_tokens: 7, completion_tokens: 1 } }),
        event({
          choices: [{ delta: {}, finish_reason: "stop" }],
          usage: { prompt_tokens: 7, completion_tokens: null },
        }),
        "data: [DONE]\n\n",
      ]),
    );
    expect((await run(access)).outcome).toEqual({ status: "done", usage: { prompt: 7, completion: 1 } });
  });

  test("reports no usage on a stopped reply", async () => {
    const controller = new AbortController();
    const access = routed("usage-stopped", () =>
      sse([event({ choices: [{ delta: { content: "Hi" } }], usage: { prompt_tokens: 7, completion_tokens: 1 } })]),
    );
    const outcome = await streamChat(access, {
      model: "m",
      messages,
      signal: controller.signal,
      support: new ProviderSupport(),
      onContent: () => controller.abort(),
      onReasoning: () => {},
    });
    expect(outcome).toEqual({ status: "stopped" });
  });

  test("reports stop as stopped even when [DONE] is already buffered behind the content", async () => {
    const controller = new AbortController();
    const access = routed("chat-stop-done", () => sse([`${delta("partial")}data: [DONE]\n\n`]));
    const outcome = await streamChat(access, {
      model: "m",
      messages,
      signal: controller.signal,
      support: new ProviderSupport(),
      // Stop lands after this content is handled, while [DONE] waits in the same buffer.
      onContent: () => queueMicrotask(() => controller.abort()),
      onReasoning: () => {},
    });
    expect(outcome).toEqual({ status: "stopped" });
  });

  test("reports stop as stopped, not cut off, and keeps the partial text", async () => {
    const controller = new AbortController();
    const access = routed("chat-stop", () => {
      const encoder = new TextEncoder();
      const body = new ReadableStream<Uint8Array>({
        start(stream) {
          stream.enqueue(encoder.encode(delta("Partial ")));
        },
      });
      return new Response(body, { headers: { "content-type": "text/event-stream" } });
    });
    const parts: string[] = [];
    const outcome = await streamChat(access, {
      model: "m",
      messages,
      signal: controller.signal,
      support: new ProviderSupport(),
      onContent: (text) => {
        parts.push(text);
        controller.abort();
      },
      onReasoning: () => {},
    });
    expect(outcome).toEqual({ status: "stopped" });
    expect(parts.join("")).toBe("Partial ");
  });

  test("reports stop before the response arrives as stopped", async () => {
    const controller = new AbortController();
    const access = routed("chat-stop-early", async () => {
      await Bun.sleep(5000);
      return sse([delta("late")]);
    });
    setTimeout(() => controller.abort(), 20);
    expect(await run(access, controller.signal)).toEqual({ outcome: { status: "stopped" }, text: "", reasoning: "" });
  });

  test("does not follow a redirect, so the conversation is never resent elsewhere", async () => {
    const target = routed("chat-redirect-target", () => sse([delta("Hi", "stop")]));
    received.delete("chat-redirect-target");
    const access = routed("chat-redirect", () => Response.redirect(`${target.provider.baseUrl}/chat/completions`, 307));
    expect((await run(access)).outcome).toMatchObject({ status: "failed", error: { kind: "redirected", status: 307 } });
    expect(received.has("chat-redirect-target")).toBe(false);
  });

  test("cancels a stream whose line never ends and reports it as too large", async () => {
    const access = routed("chat-endless-line", () => endless(`${delta("Partial ")}data: `, "x".repeat(64 * 1024)));
    const { outcome, text } = await run(access);
    expect(text).toBe("Partial ");
    expect(outcome).toEqual({
      status: "failed",
      error: { kind: "cutOff", provider: "P-chat-endless-line", reason: "tooLarge" },
    });
  });

  test("stops a reply longer than the cap, keeping the text received under it", async () => {
    const piece = "x".repeat(512 * 1024);
    const access = routed("chat-endless-reply", () => endless("", delta(piece)));
    const { outcome, text } = await run(access);
    expect(outcome).toEqual({
      status: "failed",
      error: { kind: "cutOff", provider: "P-chat-endless-reply", reason: "tooLarge" },
    });
    expect(text.length).toBeLessThanOrEqual(REPLY_MAX_LENGTH);
    expect(text.length).toBeGreaterThan(REPLY_MAX_LENGTH - piece.length);
  });

  test("counts reasoning toward the reply cap, with the answer", async () => {
    const piece = "x".repeat(512 * 1024);
    const access = routed("chat-endless-reasoning", () => endless(delta("Answer"), reasoningDelta(piece)));
    const { outcome, text, reasoning } = await run(access);
    expect(outcome).toEqual({
      status: "failed",
      error: { kind: "cutOff", provider: "P-chat-endless-reasoning", reason: "tooLarge" },
    });
    expect(text).toBe("Answer");
    expect(text.length + reasoning.length).toBeLessThanOrEqual(REPLY_MAX_LENGTH);
    expect(text.length + reasoning.length).toBeGreaterThan(REPLY_MAX_LENGTH - piece.length);
  });

  test("classifies connection refused, 401, and a 500 the same way as model listing", async () => {
    expect((await run(refused)).outcome).toMatchObject({ status: "failed", error: { kind: "unreachable" } });
    const unauthorized = routed("chat-401", () => new Response("", { status: 401 }));
    expect((await run(unauthorized)).outcome).toEqual({
      status: "failed",
      error: { kind: "invalidKey", provider: "P-chat-401", status: 401 },
    });
    const rejected = routed("chat-404", () =>
      Response.json({ error: { message: "model 'nope' not found" } }, { status: 404 }),
    );
    expect((await run(rejected)).outcome).toEqual({
      status: "failed",
      error: { kind: "rejected", provider: "P-chat-404", status: 404, detail: "model 'nope' not found" },
    });
  });
});

describe("the usage field", () => {
  const messages = [{ role: "user" as const, content: "Hi" }];
  const reply = () => sse([delta("Hi", "stop"), "data: [DONE]\n\n"]);
  const refusal = (status: number) => () => Response.json({ error: { message: "unknown field" } }, { status });

  /**
   * `access` answered by `answers` in turn, the last one repeating; returns whether each request received carried the
   * usage field, in order.
   */
  function scripted(prefix: string, answers: Handler[], name = `P-${prefix}`) {
    const askedUsage: boolean[] = [];
    routes.set(prefix, (request) => {
      askedUsage.push("stream_options" in JSON.parse(received.get(prefix)?.body ?? "{}"));
      const answer = answers[Math.min(askedUsage.length, answers.length) - 1]!;
      return answer(request);
    });
    const access: ProviderAccess = {
      provider: { name, baseUrl: `http://localhost:${server.port}/${prefix}/v1` },
      apiKey: undefined,
    };
    return { access, askedUsage };
  }

  async function chat(access: ProviderAccess, support: ProviderSupport, model = "m", signal?: AbortSignal) {
    return await streamChat(access, {
      model,
      messages,
      signal: signal ?? new AbortController().signal,
      support,
      onContent: () => {},
      onReasoning: () => {},
    });
  }

  for (const status of [400, 422]) {
    test(`sends a ${status} once more without the field, then leaves the field out for that model`, async () => {
      const support = new ProviderSupport();
      const { access, askedUsage } = scripted(`field-refused-${status}`, [refusal(status), reply]);
      expect(await chat(access, support)).toEqual({ status: "done" });
      expect(askedUsage).toEqual([true, false]);
      expect(support.usageField(access.provider, "m")).toBe("refuses");
      expect(await chat(access, support)).toEqual({ status: "done" });
      expect(askedUsage).toEqual([true, false, false]);
    });
  }

  test("reports the second request's error when it fails too, and asks for usage again next time", async () => {
    const support = new ProviderSupport();
    const { access, askedUsage } = scripted("field-both-fail", [
      refusal(400),
      () => Response.json({ error: { message: "context too long" } }, { status: 400 }),
      reply,
    ]);
    expect(await chat(access, support)).toEqual({
      status: "failed",
      error: { kind: "rejected", provider: "P-field-both-fail", status: 400, detail: "context too long" },
    });
    expect(askedUsage).toEqual([true, false]);
    expect(support.usageField(access.provider, "m")).toBe("unknown");
    await chat(access, support);
    expect(askedUsage).toEqual([true, false, true]);
  });

  test("sends a 400 once only once the model's stream has started with the field", async () => {
    const support = new ProviderSupport();
    const { access, askedUsage } = scripted("field-accepted", [reply, refusal(400)]);
    expect(await chat(access, support)).toEqual({ status: "done" });
    expect(support.usageField(access.provider, "m")).toBe("accepts");
    expect(await chat(access, support)).toMatchObject({ status: "failed", error: { kind: "rejected", status: 400 } });
    expect(askedUsage).toEqual([true, true]);
  });

  test("counts a started stream that then carries an error event as the field accepted", async () => {
    const support = new ProviderSupport();
    const { access, askedUsage } = scripted("field-error-event", [
      () => sse([`data: ${JSON.stringify({ error: { message: "out of memory" } })}\n\n`]),
      refusal(400),
    ]);
    expect(await chat(access, support)).toMatchObject({ status: "failed", error: { reason: "providerError" } });
    expect(support.usageField(access.provider, "m")).toBe("accepts");
    await chat(access, support);
    expect(askedUsage).toEqual([true, true]);
  });

  for (const status of [401, 500]) {
    test(`sends a ${status} once`, async () => {
      const support = new ProviderSupport();
      const { access, askedUsage } = scripted(`field-status-${status}`, [refusal(status), reply]);
      expect(await chat(access, support)).toMatchObject({ status: "failed" });
      expect(askedUsage).toEqual([true]);
      expect(support.usageField(access.provider, "m")).toBe("unknown");
    });
  }

  test("sends nothing more when Stop lands after the 400's headers", async () => {
    const support = new ProviderSupport();
    const stop = new AbortController();
    const { access, askedUsage } = scripted("field-stop-first", [
      () => {
        // The headers go at once; the body waits until Stop.
        const body = new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(new TextEncoder().encode('{"error":'));
            setTimeout(() => stop.abort(), 50);
          },
        });
        return new Response(body, { status: 400, headers: { "content-type": "application/json" } });
      },
      reply,
    ]);
    expect(await chat(access, support, "m", stop.signal)).toEqual({ status: "stopped" });
    await Bun.sleep(50);
    expect(askedUsage).toEqual([true]);
    expect(support.usageField(access.provider, "m")).toBe("unknown");
  });

  test("sends a 400 once when another request proves the field while its body arrives", async () => {
    const { support, handler } = fieldProvedWhileBodyArrives("unknown field");
    const { access, askedUsage } = scripted("field-proved-meanwhile", [handler, reply]);
    expect(await chat(access, support)).toEqual({
      status: "failed",
      error: { kind: "rejected", provider: "P-field-proved-meanwhile", status: 400, detail: "unknown field" },
    });
    expect(askedUsage).toEqual([true]);
    expect(support.usageField(access.provider, "m")).toBe("accepts");
  });

  test("leaves the model unknown when Stop lands before the second request's headers", async () => {
    const support = new ProviderSupport();
    const stop = new AbortController();
    let answer: (response: Response) => void = () => {};
    const { access, askedUsage } = scripted("field-stop-second", [
      refusal(400),
      () => {
        stop.abort();
        return new Promise<Response>((resolve) => {
          answer = resolve;
        });
      },
    ]);
    try {
      expect(await chat(access, support, "m", stop.signal)).toEqual({ status: "stopped" });
      expect(askedUsage).toEqual([true, false]);
      expect(support.usageField(access.provider, "m")).toBe("unknown");
    } finally {
      answer(reply());
    }
  });

  test("remembers apart two base URLs under one name and two models of one provider", async () => {
    const support = new ProviderSupport();
    const first = scripted("field-apart-a", [refusal(400), reply], "Same");
    const second = scripted("field-apart-b", [reply], "Same");
    await chat(first.access, support);
    expect(support.usageField(first.access.provider, "m")).toBe("refuses");
    await chat(second.access, support);
    expect(second.askedUsage).toEqual([true]);
    expect(support.usageField(second.access.provider, "m")).toBe("accepts");
    await chat(first.access, support, "other");
    expect(first.askedUsage).toEqual([true, false, true]);
    expect(support.usageField(first.access.provider, "other")).toBe("accepts");
    expect(support.usageField(first.access.provider, "m")).toBe("refuses");
  });
});

describe("the rate limit wait", () => {
  const reply = () => sse([delta("Hi", "stop"), "data: [DONE]\n\n"]);
  const limited =
    (headers: Record<string, string> = {}, message = "Rate limit exceeded") =>
    () =>
      Response.json({ error: { message } }, { status: 429, headers });
  /** The start of a JSON error body, then nothing more while the connection stays open. */
  const stalledBody = () =>
    new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode('{"error":{"message":"Rate limit'));
      },
      pull: () => new Promise<void>(() => {}),
    });

  /**
   * `access` answered by `answers` in turn, the last one repeating; `sent()`: how many requests arrived; `bodies`: the
   * body of each, in order.
   */
  function scripted(prefix: string, answers: Handler[]) {
    const bodies: string[] = [];
    const access = routed(prefix, (request) => {
      bodies.push(received.get(prefix)?.body ?? "");
      return answers[Math.min(bodies.length, answers.length) - 1]!(request);
    });
    return { access, bodies, sent: () => bodies.length };
  }

  /**
   * A wall clock and a steady clock that each fake wait moves on at once; `advance` moves both as a slow provider
   * would, `setBack` the wall clock alone as a user setting the Mac's clock back would.
   */
  function fakeClock() {
    let offset = 0;
    let setBackBy = 0;
    return {
      now: () => Date.now() + offset - setBackBy,
      steadyNow: () => performance.now() + offset,
      advance: (ms: number) => {
        offset += ms;
      },
      setBack: (ms: number) => {
        setBackBy += ms;
      },
    };
  }

  /**
   * Streams through `access` on `clock`, with a sleep that records each wait and moves `clock` on at once, by
   * `oversleep` more than the wait (a Mac asleep while its timer runs), unless `signal` aborts.
   */
  async function chat(
    access: ProviderAccess,
    {
      signal = new AbortController().signal,
      support = new ProviderSupport(),
      clock = fakeClock(),
      timeoutMs,
      oversleep = 0,
    }: {
      signal?: AbortSignal;
      support?: ProviderSupport;
      clock?: ReturnType<typeof fakeClock>;
      timeoutMs?: number;
      oversleep?: number;
    } = {},
  ) {
    const waits: number[] = [];
    const retryAts: number[] = [];
    let content = "";
    const outcome = await streamChat(access, {
      model: "m",
      messages: [{ role: "user", content: "Hi" }],
      signal,
      support,
      onContent: (text) => {
        content += text;
      },
      onReasoning: () => {},
      onRateLimited: (at) => retryAts.push(at),
      network: {
        now: clock.now,
        steadyNow: clock.steadyNow,
        sleep: async (ms, waitSignal) => {
          waits.push(ms);
          clock.advance(ms + oversleep);
          return !waitSignal.aborted;
        },
        ...(timeoutMs === undefined ? {} : { timeoutMs }),
      },
    });
    return { outcome, waits, retryAts, content };
  }

  test("waits as long as Retry-After says, over the body's hint, then sends again and streams the reply", async () => {
    const hinted = limited({ "retry-after": "7" }, "Please try again in 60s.");
    const { access, sent } = scripted("limit-header", [hinted, reply]);
    const before = Date.now();
    const { outcome, waits, retryAts, content } = await chat(access);
    expect(outcome).toEqual({ status: "done" });
    expect(content).toBe("Hi");
    expect(sent()).toBe(2);
    expect(waits).toHaveLength(1);
    expect(waits[0]).toBeGreaterThan(7_000);
    expect(waits[0]).toBeLessThanOrEqual(8_000);
    expect(retryAts[0]).toBeGreaterThanOrEqual(before + waits[0]!);
  });

  test("waits until the reset the body names when no header says it", async () => {
    const reset = new Date(Date.now() + 30_000)
      .toISOString()
      .replace("T", " ")
      .replace(/\.\d+Z$/, " UTC");
    const message = `Rate limit exceeded. Limit type: tokens. Remaining: 0. Limit resets at: ${reset}`;
    const { access } = scripted("limit-body", [limited({}, message), reply]);
    const { outcome, waits } = await chat(access);
    expect(outcome).toEqual({ status: "done" });
    expect(waits[0]).toBeGreaterThan(28_000);
    expect(waits[0]).toBeLessThanOrEqual(31_000);
  });

  test("reads the reset a JSON error message names after a line break", async () => {
    const { access } = scripted("limit-break", [limited({}, "Rate limit reached.\nPlease try again in\n60s."), reply]);
    const { outcome, waits } = await chat(access);
    expect(outcome).toEqual({ status: "done" });
    expect(waits[0]).toBeGreaterThan(59_000);
    expect(waits[0]).toBeLessThanOrEqual(61_000);
  });

  test("doubles its wait when the provider says nothing about the reset", async () => {
    const { access, sent } = scripted("limit-backoff", [limited(), limited(), limited(), reply]);
    const { outcome, waits } = await chat(access);
    expect(outcome).toEqual({ status: "done" });
    expect(waits).toEqual([10_000, 20_000, 40_000]);
    expect(sent()).toBe(4);
  });

  test("doubles only the waits without a named reset, all of them in one 5-minute budget", async () => {
    const hinted = limited({ "retry-after": "0" });
    const answers = [hinted, hinted, hinted, hinted, hinted, limited(), hinted, limited(), limited(), limited()];
    const { access, sent } = scripted("limit-mixed", answers);
    const { outcome, waits } = await chat(access);
    expect(outcome).toMatchObject({ status: "failed", error: { kind: "rejected", status: 429 } });
    // [>]: 5 s on the hinted 429s, then 10, 1, 20, 40, 80 s; a last 160 s wait would bring the 156 s past 300 s.
    expect(waits).toEqual([1_000, 1_000, 1_000, 1_000, 1_000, 10_000, 1_000, 20_000, 40_000, 80_000]);
    expect(sent()).toBe(11);
  });

  test("reports the 429 without waiting when the reset is more than 5 minutes away", async () => {
    const { access, sent } = scripted("limit-far", [limited({ "retry-after": "301" }), reply]);
    const { outcome, waits } = await chat(access);
    expect(outcome).toEqual({
      status: "failed",
      error: { kind: "rejected", provider: "P-limit-far", status: 429, detail: "Rate limit exceeded" },
    });
    expect(waits).toEqual([]);
    expect(sent()).toBe(1);
  });

  test("reports the last 429 once a resend would come more than 5 minutes after the first 429", async () => {
    const { access, sent } = scripted("limit-endless", [limited()]);
    const { outcome, waits } = await chat(access);
    expect(outcome).toMatchObject({ status: "failed", error: { kind: "rejected", status: 429 } });
    // [>]: A fifth wait, 160 s, would bring the 150 s waited so far past 300 s.
    expect(waits).toEqual([10_000, 20_000, 40_000, 80_000]);
    expect(sent()).toBe(5);
  });

  test("keeps every resend within 5 minutes of the first 429 when the Mac's clock is set back", async () => {
    const clock = fakeClock();
    const setBack = () => {
      clock.setBack(120_000);
      return limited()();
    };
    const { access, sent } = scripted("limit-set-back", [limited(), setBack, limited()]);
    const { outcome, waits } = await chat(access, { clock });
    expect(outcome).toMatchObject({ status: "failed", error: { kind: "rejected", status: 429 } });
    // [>]: The 2 minutes the clock went back do not buy a fifth, 160 s wait past the 150 s waited.
    expect(waits).toEqual([10_000, 20_000, 40_000, 80_000]);
    expect(sent()).toBe(5);
  });

  test("counts the time 429s take to arrive in the 5 minutes, not the waits alone", async () => {
    const clock = fakeClock();
    // [>]: Each 429 arrives 100 s after its request, and its body stalls until the network timeout.
    const slow = () => {
      clock.advance(100_000);
      return new Response(stalledBody(), { status: 429 });
    };
    const { access, sent } = scripted("limit-slow-429", [slow]);
    const { outcome, waits } = await chat(access, { clock, timeoutMs: 200 });
    expect(outcome).toMatchObject({ status: "failed", error: { kind: "rejected", status: 429, detail: "" } });
    // [>]: 429s at 0, 110, 230, then 370 s, past the 300 s the request is held at most.
    expect(waits).toEqual([10_000, 20_000, 40_000]);
    expect(sent()).toBe(4);
  });

  test("reports the 429, sending nothing more, when the wait ends after the 5 minutes", async () => {
    const { access, sent } = scripted("limit-overslept", [limited(), reply]);
    // [>]: A 10 s wait scheduled well within the 5 minutes, whose timer fires 5 minutes late.
    const { outcome, waits } = await chat(access, { oversleep: RATE_LIMIT_MAX_WAIT_MS });
    expect(outcome).toEqual({
      status: "failed",
      error: { kind: "rejected", provider: "P-limit-overslept", status: 429, detail: "Rate limit exceeded" },
    });
    expect(waits).toEqual([10_000]);
    expect(sent()).toBe(1);
  });

  test("reports the 429, sending nothing more, when a usage-field refusal arrives after the 5 minutes", async () => {
    const clock = fakeClock();
    const lateRefusal = () => {
      clock.advance(RATE_LIMIT_MAX_WAIT_MS);
      return Response.json({ error: { message: "unknown field" } }, { status: 400 });
    };
    const { access, sent } = scripted("limit-usage-late", [limited(), lateRefusal, reply]);
    const { outcome, waits } = await chat(access, { clock });
    expect(outcome).toEqual({
      status: "failed",
      error: { kind: "rejected", provider: "P-limit-usage-late", status: 429, detail: "Rate limit exceeded" },
    });
    expect(waits).toEqual([10_000]);
    expect(sent()).toBe(2);
  });

  test("stops reading a 429 body for its reset at the 5 minutes, and reports the 429", async () => {
    const clock = fakeClock();
    const late = () => {
      clock.advance(288_500);
      return new Response(stalledBody(), { status: 429 });
    };
    const { access, sent } = scripted("limit-late-body", [limited(), late]);
    const started = Date.now();
    const { outcome, waits } = await chat(access, { clock, timeoutMs: 20_000 });
    expect(outcome).toMatchObject({
      status: "failed",
      error: { kind: "rejected", status: 429, detail: "", bodyReadError: expect.stringContaining("5 minutes") },
    });
    expect(waits).toEqual([10_000]);
    expect(sent()).toBe(2);
    // [>]: About 1.5 s were left of the 5 minutes, far below the 20 s network timeout.
    expect(Date.now() - started).toBeLessThan(5_000);
  });

  test("keeps every resend within 5 minutes of the first 429 whichever mu a delay is written with", async () => {
    const { access } = scripted("limit-mu", [limited({}, "Please try again in 850\u03bcs.")]);
    const { outcome, waits } = await chat(access);
    expect(outcome).toMatchObject({ status: "failed", error: { kind: "rejected", status: 429 } });
    // [>]: 850 µs, rounded to 1 ms and often already past, then the 1 s margin, each time.
    for (const wait of waits) expect(wait === 1_000 || wait === 1_001).toBe(true);
    expect(waits.length).toBeGreaterThan(250);
    expect(waits.length).toBeLessThanOrEqual(300);
  });

  test("backs off on a 429 body in an unsupported encoding, and reports the encoding at last", async () => {
    const zstd = () => new Response("not zstd", { status: 429, headers: { "content-encoding": "zstd" } });
    const once = scripted("limit-zstd-backoff", [zstd, reply]);
    const waited = await chat(once.access);
    expect(waited.outcome).toEqual({ status: "done" });
    expect(waited.waits).toEqual([10_000]);
    expect(once.sent()).toBe(2);

    const always = scripted("limit-zstd-endless", [zstd]);
    const { outcome, waits } = await chat(always.access);
    expect(outcome).toMatchObject({ status: "failed", error: { kind: "invalidResponse", encoding: "zstd" } });
    expect(waits).toEqual([10_000, 20_000, 40_000, 80_000]);
  });

  test("reads no reset from a 429 body cut at its size cap", async () => {
    const hint = "Try again in 1m";
    // [>]: 64 KiB, the error body cap, end right after "1m" of "1m30s".
    const body = `${"x".repeat(64 * 1024 - hint.length)}${hint}30s`;
    const { access } = scripted("limit-capped", [() => new Response(body, { status: 429 }), reply]);
    const { outcome, waits } = await chat(access);
    expect(outcome).toEqual({ status: "done" });
    expect(waits).toEqual([10_000]);
  });

  test("ends stopped, sending nothing more, when Stop lands during the wait", async () => {
    const { access, sent } = scripted("limit-stop", [limited({ "retry-after": "5" }), reply]);
    const stop = new AbortController();
    const outcome = await streamChat(access, {
      model: "m",
      messages: [{ role: "user", content: "Hi" }],
      signal: stop.signal,
      support: new ProviderSupport(),
      onContent: () => {},
      onReasoning: () => {},
      onRateLimited: () => stop.abort(),
    });
    expect(outcome).toEqual({ status: "stopped" });
    expect(sent()).toBe(1);
  });

  test("waits on Retry-After without decoding a body in an unsupported encoding", async () => {
    const zstd = () =>
      new Response("not zstd", { status: 429, headers: { "retry-after": "7", "content-encoding": "zstd" } });
    const { access, sent } = scripted("limit-zstd", [zstd, reply]);
    const { outcome, waits } = await chat(access);
    expect(outcome).toEqual({ status: "done" });
    expect(waits).toHaveLength(1);
    expect(waits[0]).toBeGreaterThan(7_000);
    expect(sent()).toBe(2);
  });

  test("waits on Retry-After without reading a body that stalls after the headers", async () => {
    const stalled = () => new Response(stalledBody(), { status: 429, headers: { "retry-after": "7" } });
    const { access, sent } = scripted("limit-stalled", [stalled, reply]);
    const { outcome, waits } = await chat(access);
    expect(outcome).toEqual({ status: "done" });
    expect(waits).toHaveLength(1);
    expect(waits[0]).toBeGreaterThan(7_000);
    expect(sent()).toBe(2);
  });

  test("counts a delay the body names from the headers, not from the end of a slow body", async () => {
    const encoder = new TextEncoder();
    const slow = () => {
      let pulls = 0;
      const body = new ReadableStream<Uint8Array>({
        async pull(controller) {
          if (pulls++ === 0) return controller.enqueue(encoder.encode('{"error":{"message":"Try again in 1s."'));
          await Bun.sleep(1_500);
          controller.enqueue(encoder.encode("}}"));
          controller.close();
        },
      });
      return new Response(body, { status: 429 });
    };
    const { access } = scripted("limit-slow", [slow, reply]);
    const { outcome, waits } = await chat(access);
    expect(outcome).toEqual({ status: "done" });
    // [>]: The reset passed while the body arrived -> the margin alone is left to wait.
    expect(waits).toEqual([1_000]);
  });

  test("sends again the very body the 429 answered, after a refused usage field", async () => {
    const refusal = () => Response.json({ error: { message: "unknown field" } }, { status: 400 });
    const { access, bodies } = scripted("limit-usage", [refusal, limited({ "retry-after": "1" }), reply]);
    const support = new ProviderSupport();
    const { outcome, waits } = await chat(access, { support });
    expect(outcome).toEqual({ status: "done" });
    expect(waits).toHaveLength(1);
    expect(bodies.map((body) => "stream_options" in JSON.parse(body))).toEqual([true, false, false]);
    expect(bodies[2]).toBe(bodies[1]!);
    expect(support.usageField(access.provider, "m")).toBe("refuses");
  });

  test("shares one 5-minute budget between the request and its resend without the usage field", async () => {
    const refusal = () => Response.json({ error: { message: "unknown field" } }, { status: 400 });
    const { access, sent } = scripted("limit-usage-budget", [limited(), limited(), refusal, limited()]);
    const { outcome, waits } = await chat(access);
    expect(outcome).toMatchObject({ status: "failed", error: { kind: "rejected", status: 429 } });
    // [>]: Two 429s and their waits, the 400, then two 429s waited out and a last one past the budget.
    expect(waits).toEqual([10_000, 20_000, 40_000, 80_000]);
    expect(sent()).toBe(6);
  });

  test("never waits on another status", async () => {
    const { access, sent } = scripted("limit-503", [
      () => Response.json({ error: { message: "down" } }, { status: 503, headers: { "retry-after": "1" } }),
      reply,
    ]);
    const { outcome, waits } = await chat(access);
    expect(outcome).toMatchObject({ status: "failed", error: { kind: "rejected", status: 503 } });
    expect(waits).toEqual([]);
    expect(sent()).toBe(1);
  });
});

describe("compressed responses", () => {
  const modelList = '{"data":[{"id":"m"}]}';
  const reply = [
    event({ choices: [{ delta: { content: "Hel" } }] }),
    event({ choices: [{ delta: { content: "lo" } }] }),
    "data: [DONE]\n\n",
  ].join("");

  function encoded(body: Uint8Array, encoding: string, init?: ResponseInit): Response {
    return new Response(new Uint8Array(body), { ...init, headers: { ...init?.headers, "content-encoding": encoding } });
  }

  async function chat(access: ProviderAccess) {
    const parts: string[] = [];
    const outcome = await streamChat(access, {
      model: "m",
      messages: [{ role: "user", content: "Hi" }],
      signal: new AbortController().signal,
      support: new ProviderSupport(),
      onContent: (text) => parts.push(text),
      onReasoning: () => {},
    });
    return { outcome, text: parts.join("") };
  }

  test("asks for gzip, deflate, and br", async () => {
    const access = routed("enc-accept", () => Response.json({ data: [] }));
    await listModels(access);
    expect(received.get("enc-accept")?.headers.get("accept-encoding")).toBe("gzip, deflate, br");
  });

  test("decodes a gzip model list", async () => {
    const access = routed("enc-gzip-models", () => encoded(gzipSync(modelList), "gzip"));
    expect(await listModels(access)).toEqual({ ok: true, models: ["m"] });
  });

  test("decodes a gzip reply stream", async () => {
    const access = routed("enc-gzip-chat", () =>
      encoded(gzipSync(reply), "gzip", { headers: { "content-type": "text/event-stream" } }),
    );
    expect(await chat(access)).toEqual({ outcome: { status: "done" }, text: "Hello" });
  });

  test("decodes br and deflate", async () => {
    const br = routed("enc-br", () => encoded(brotliCompressSync(modelList), "br"));
    expect(await listModels(br)).toEqual({ ok: true, models: ["m"] });
    const deflate = routed("enc-deflate", () => encoded(deflateSync(reply), "deflate"));
    expect(await chat(deflate)).toEqual({ outcome: { status: "done" }, text: "Hello" });
  });

  test("decodes a compressed error body", async () => {
    const access = routed("enc-500", () =>
      encoded(gzipSync('{"error":{"message":"overloaded"}}'), "gzip", { status: 500 }),
    );
    expect(await listModels(access)).toEqual({
      ok: false,
      error: { kind: "rejected", provider: "P-enc-500", status: 500, detail: "overloaded" },
    });
  });

  test("applies the size cap to decoded bytes, so a small compressed body cannot expand past it", async () => {
    const bomb = gzipSync(`{"data":[${'{"id":"m"},'.repeat(MODEL_LIST_MAX_BYTES / 10)}{"id":"m"}]}`);
    expect(bomb.byteLength).toBeLessThan(MODEL_LIST_MAX_BYTES / 100);
    const access = routed("enc-bomb", () => encoded(bomb, "gzip"));
    expect(await listModels(access)).toEqual({
      ok: false,
      error: { kind: "cutOff", provider: "P-enc-bomb", reason: "listTooLarge" },
    });
  });

  test("ends the download of an endless compressed model list once its decoded size passes the cap", async () => {
    let cancelled!: () => void;
    const downloadEnded = new Promise<void>((resolve) => (cancelled = resolve));
    const head = gzipSync('{"data":[');
    const filler = gzipSync('{"id":"m"},'.repeat(10_000));
    let sentHead = false;
    const body = new ReadableStream<Uint8Array>({
      pull(stream) {
        stream.enqueue(new Uint8Array(sentHead ? filler : head));
        sentHead = true;
      },
      cancel: () => cancelled(),
    });
    const access = routed("enc-endless", () => new Response(body, { headers: { "content-encoding": "gzip" } }));
    expect(await listModels(access)).toEqual({
      ok: false,
      error: { kind: "cutOff", provider: "P-enc-endless", reason: "listTooLarge" },
    });
    expect(
      await Promise.race([downloadEnded.then(() => "ended"), Bun.sleep(2000).then(() => "still downloading")]),
    ).toBe("ended");
  });

  test("reports a body that does not decode as cut off, with the decoder's cause", async () => {
    const access = routed("enc-corrupt", () => encoded(new TextEncoder().encode(modelList), "gzip"));
    const result = await listModels(access);
    expect(result).toMatchObject({ ok: false, error: { kind: "cutOff", reason: "listDropped" } });
  });

  test("stops a compressed endless stream and ends its download", async () => {
    const controller = new AbortController();
    let cancelled!: () => void;
    const downloadEnded = new Promise<void>((resolve) => (cancelled = resolve));
    // [>]: Concatenated gzip members: each chunk decodes on its own, like a server flushing per event.
    const piece = gzipSync(event({ choices: [{ delta: { content: "x" } }] }));
    const body = new ReadableStream<Uint8Array>({
      pull: (stream) => stream.enqueue(new Uint8Array(piece)),
      cancel: () => cancelled(),
    });
    const access = routed(
      "enc-stop",
      () => new Response(body, { headers: { "content-type": "text/event-stream", "content-encoding": "gzip" } }),
    );
    const outcome = await streamChat(access, {
      model: "m",
      messages: [{ role: "user", content: "Hi" }],
      signal: controller.signal,
      support: new ProviderSupport(),
      onContent: () => controller.abort(),
      onReasoning: () => {},
    });
    expect(outcome).toEqual({ status: "stopped" });
    expect(
      await Promise.race([downloadEnded.then(() => "ended"), Bun.sleep(2000).then(() => "still downloading")]),
    ).toBe("ended");
  });

  test("reads coding names case-insensitively, as RFC 9110 defines them", async () => {
    const access = routed("enc-upper", () => encoded(gzipSync(modelList), " GZIP "));
    expect(await listModels(access)).toEqual({ ok: true, models: ["m"] });
  });

  test.each(["__proto__", "constructor", "toString", "gzip, br", "gzip,gzip"])(
    "reports Content-Encoding %p as an invalid response, never a crash",
    async (value) => {
      const access = routed(`enc-odd-${encodeURIComponent(value)}`, () =>
        encoded(new TextEncoder().encode(modelList), value),
      );
      expect(await listModels(access)).toMatchObject({
        ok: false,
        error: { kind: "invalidResponse", detail: "", encoding: value.toLowerCase() },
      });
    },
  );

  test("reports an unknown encoding as an invalid response naming it, for listing and chat", async () => {
    const listing = routed("enc-zstd", () => encoded(new TextEncoder().encode(modelList), "zstd"));
    expect(await listModels(listing)).toEqual({
      ok: false,
      error: { kind: "invalidResponse", provider: "P-enc-zstd", detail: "", encoding: "zstd" },
    });
    const chatting = routed("enc-zstd-chat", () => encoded(new TextEncoder().encode(reply), "zstd"));
    expect(await chat(chatting)).toEqual({
      outcome: {
        status: "failed",
        error: { kind: "invalidResponse", provider: "P-enc-zstd-chat", detail: "", encoding: "zstd" },
      },
      text: "",
    });
  });
});

describe("timeouts", () => {
  const network = { timeoutMs: 50 };

  /** Raw TCP server: `reply` (or nothing) per request, then the connection stays open and silent. */
  function silentServer(reply?: string) {
    return Bun.listen({
      hostname: "127.0.0.1",
      port: 0,
      socket: {
        data(socket) {
          if (reply !== undefined) socket.write(reply);
        },
      },
    });
  }

  function at(port: number, name: string): ProviderAccess {
    return { provider: { name, baseUrl: `http://127.0.0.1:${port}/v1` }, apiKey: undefined };
  }

  /**
   * Runs `run` with the global timers watched, then waits past `delay` and returns how many timers of `delay` ms
   * fired after `run` settled. The client's deadline is the only timer with that delay.
   */
  async function timersFiredAfter(delay: number, run: () => Promise<unknown>): Promise<number> {
    const realSetTimeout = globalThis.setTimeout;
    let settled = false;
    let firedAfter = 0;
    globalThis.setTimeout = ((callback: (...args: unknown[]) => void, ms?: number, ...args: unknown[]) =>
      realSetTimeout(
        (...callArgs: unknown[]) => {
          if (ms === delay && settled) firedAfter++;
          callback(...callArgs);
        },
        ms,
        ...args,
      )) as typeof setTimeout;
    try {
      await run();
      settled = true;
      await Bun.sleep(delay * 3);
      return firedAfter;
    } finally {
      globalThis.setTimeout = realSetTimeout;
    }
  }

  test("reports a key that cannot go in a header without leaving its deadline behind", async () => {
    const listener = silentServer();
    try {
      for (const apiKey of ["k€y", "line\nbreak"]) {
        const access: ProviderAccess = {
          provider: { name: "Bad key", baseUrl: `http://127.0.0.1:${listener.port}/v1` },
          apiKey,
        };
        const fired = await timersFiredAfter(41, async () => {
          expect(await listModels(access, { timeoutMs: 41 })).toMatchObject({
            ok: false,
            error: { kind: "unreachable" },
          });
        });
        expect(fired).toBe(0);
      }
    } finally {
      listener.stop(true);
    }
  });

  test("reports a provider that accepts the connection but never answers as unreachable, saying it timed out", async () => {
    const listener = silentServer();
    try {
      const result = await listModels(at(listener.port, "Mute"), network);
      expect(result).toMatchObject({ ok: false, error: { kind: "unreachable", provider: "Mute" } });
      if (!result.ok && result.error.kind === "unreachable") expect(result.error.cause).toContain("timed out");
    } finally {
      listener.stop(true);
    }
  });

  test("reports a host name that never resolves as unreachable, saying it timed out", async () => {
    const stalledLookup = () => {
      // [>]: Never calls back, like a DNS server that does not answer.
    };
    const access: ProviderAccess = {
      provider: { name: "Nowhere", baseUrl: "http://stalled.example.test/v1" },
      apiKey: undefined,
    };
    const result = await listModels(access, { ...network, lookup: stalledLookup });
    expect(result).toMatchObject({ ok: false, error: { kind: "unreachable", provider: "Nowhere" } });
    if (!result.ok && result.error.kind === "unreachable") expect(result.error.cause).toContain("timed out");
  });

  test("reports silence after the headers as a dropped reply that says how long nothing came", async () => {
    const head = "HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n";
    const models = silentServer(`${head}Content-Type: application/json\r\n\r\n2\r\n{"\r\n`);
    const chat = silentServer(`${head}Content-Type: text/event-stream\r\n\r\n${chunk(delta("Partial "))}`);
    try {
      expect(await listModels(at(models.port, "Stall"), network)).toEqual({
        ok: false,
        error: {
          kind: "cutOff",
          provider: "Stall",
          reason: "listDropped",
          cause: "no data from the provider for 0.05 s",
        },
      });
      const parts: string[] = [];
      const outcome = await streamChat(at(chat.port, "Stall"), {
        model: "m",
        messages: [{ role: "user", content: "Hi" }],
        signal: new AbortController().signal,
        support: new ProviderSupport(),
        onContent: (text) => parts.push(text),
        onReasoning: () => {},
        network,
      });
      expect(outcome).toEqual({
        status: "failed",
        error: { kind: "cutOff", provider: "Stall", reason: "dropped", cause: "no data from the provider for 0.05 s" },
      });
      expect(parts.join("")).toBe("Partial ");
    } finally {
      models.stop(true);
      chat.stop(true);
    }
  });

  test("replaces the key in runtime error text: connection, body read, and dropped reply causes", async () => {
    // [>]: A key that is a word of the client's own timeout messages puts it in each runtime cause.
    const keyed = (port: number): ProviderAccess => ({ ...at(port, "Keyed"), apiKey: "provider" });
    const head = "HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n";
    const mute = silentServer();
    const rejected = silentServer("HTTP/1.1 500 Internal Server Error\r\nTransfer-Encoding: chunked\r\n\r\n");
    const models = silentServer(`${head}Content-Type: application/json\r\n\r\n2\r\n{"\r\n`);
    const chat = silentServer(`${head}Content-Type: text/event-stream\r\n\r\n${chunk(delta("Partial "))}`);
    try {
      expect(await listModels(keyed(mute.port), network)).toEqual({
        ok: false,
        error: {
          kind: "unreachable",
          provider: "Keyed",
          baseUrl: `http://127.0.0.1:${mute.port}/v1`,
          cause: "timed out: no response from the [API key] within 0.05 s",
        },
      });
      expect(await listModels(keyed(rejected.port), network)).toEqual({
        ok: false,
        error: {
          kind: "rejected",
          provider: "Keyed",
          status: 500,
          detail: "",
          bodyReadError: "no data from the [API key] for 0.05 s",
        },
      });
      expect(await listModels(keyed(models.port), network)).toEqual({
        ok: false,
        error: {
          kind: "cutOff",
          provider: "Keyed",
          reason: "listDropped",
          cause: "no data from the [API key] for 0.05 s",
        },
      });
      const outcome = await streamChat(keyed(chat.port), {
        model: "m",
        messages: [{ role: "user", content: "Hi" }],
        signal: new AbortController().signal,
        support: new ProviderSupport(),
        onContent: () => {},
        onReasoning: () => {},
        network,
      });
      expect(outcome).toEqual({
        status: "failed",
        error: { kind: "cutOff", provider: "Keyed", reason: "dropped", cause: "no data from the [API key] for 0.05 s" },
      });
    } finally {
      for (const listener of [mute, rejected, models, chat]) listener.stop(true);
    }
  });

  test("replaces the key in an unreadable CA file's cause and keeps the configured path", async () => {
    const caFile = "/nonexistent-broke-code/sk-test-123/ca.pem";
    const access: ProviderAccess = {
      provider: { name: "Keyed", baseUrl: "http://127.0.0.1:1/v1", caFile },
      apiKey: "sk-test-123",
    };
    const result = await listModels(access);
    if (result.ok || result.error.kind !== "caFileInvalid") throw new Error(`got ${JSON.stringify(result)}`);
    expect(result.error).toMatchObject({ provider: "Keyed", path: caFile, reason: "unreadable" });
    expect(result.error.cause).toContain("/nonexistent-broke-code/[API key]/ca.pem");
    expect(result.error.cause).not.toContain("sk-test-123");
  });

  /** Raw TCP server: headers after `headersAfter` ms, then each of `pieces` `every` ms apart, then the end. */
  function slowServer(headersAfter: number, every: number, pieces: string[]) {
    return Bun.listen({
      hostname: "127.0.0.1",
      port: 0,
      socket: {
        async data(socket) {
          await Bun.sleep(headersAfter);
          socket.write("HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nTransfer-Encoding: chunked\r\n\r\n");
          for (const piece of pieces) {
            await Bun.sleep(every);
            socket.write(chunk(piece));
          }
          socket.write("0\r\n\r\n");
        },
      },
    });
  }

  test("lets a slow but steady provider take longer than the timeout in total, and leaves no timer behind", async () => {
    // [>]: Headers and each piece come within the timeout of the previous byte; the whole takes over three timeouts.
    const listener = slowServer(140, 120, ['{"data":', '[{"id":', '"m"}', "]}"]);
    try {
      const fired = await timersFiredAfter(200, async () => {
        expect(await listModels(at(listener.port, "Slow"), { timeoutMs: 200 })).toEqual({ ok: true, models: ["m"] });
      });
      expect(fired).toBe(0);
    } finally {
      listener.stop(true);
    }
  });

  test("leaves no timer behind after a refused connection or a Stop", async () => {
    expect(await timersFiredAfter(43, () => listModels(refused, { timeoutMs: 43 }))).toBe(0);

    const listener = silentServer(
      `HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nTransfer-Encoding: chunked\r\n\r\n${chunk(delta("Partial "))}`,
    );
    try {
      const controller = new AbortController();
      const fired = await timersFiredAfter(44, async () => {
        const outcome = await streamChat(at(listener.port, "Stopped"), {
          model: "m",
          messages: [{ role: "user", content: "Hi" }],
          signal: controller.signal,
          support: new ProviderSupport(),
          onContent: () => controller.abort(),
          onReasoning: () => {},
          network: { timeoutMs: 44 },
        });
        expect(outcome).toEqual({ status: "stopped" });
      });
      expect(fired).toBe(0);
    } finally {
      listener.stop(true);
    }
  });

  function chunk(text: string): string {
    return `${Buffer.byteLength(text).toString(16)}\r\n${text}\r\n`;
  }
});

describe("bodies left unread", () => {
  /** Endless body whose `ended` resolves when the client stops downloading it. */
  function watchedEndless() {
    let cancelled!: () => void;
    const ended = new Promise<string>((resolve) => (cancelled = () => resolve("ended")));
    const body = new ReadableStream<Uint8Array>({
      pull: (stream) => stream.enqueue(new Uint8Array(64 * 1024)),
      cancel: () => cancelled(),
    });
    return { body, ended: Promise.race([ended, Bun.sleep(2000).then(() => "still downloading")]) };
  }

  test.each([
    ["401", 401, {}, "invalidKey"],
    ["302", 302, { location: "https://elsewhere/v1" }, "redirected"],
    ["zstd", 200, { "content-encoding": "zstd" }, "invalidResponse"],
  ] as const)("stops downloading the body of a %s it does not read", async (name, status, headers, kind) => {
    const { body, ended } = watchedEndless();
    const access = routed(`unread-${name}`, () => new Response(body, { status, headers }));
    expect(await listModels(access)).toMatchObject({ ok: false, error: { kind } });
    expect(await ended).toBe("ended");
  });
});

describe("lateReasoning", () => {
  test("moves the text before a bare </think> line to the reasoning, the answer starting after its blank lines", () => {
    const content =
      "The user wants a file.\n```\nunclosed fence\n</think>\n\n<write_file>\n<path>a</path>\n</write_file>";
    expect(lateReasoning(content)).toEqual({
      reasoning: "The user wants a file.\n```\nunclosed fence",
      answer: "<write_file>\n<path>a</path>\n</write_file>",
    });
  });

  test("gives an empty answer while only the reasoning has arrived", () => {
    expect(lateReasoning("Thinking.\n</think>\n")).toEqual({ reasoning: "Thinking.", answer: "" });
  });

  test("leaves content alone without a bare </think> line, after a <think>, or with the tag inside a line", () => {
    expect(lateReasoning("Just an answer.")).toBeUndefined();
    expect(lateReasoning("<think>\nplan\n</think>\nanswer")).toBeUndefined();
    expect(lateReasoning("Tags like </think> close reasoning.")).toBeUndefined();
    expect(lateReasoning("Still thinking\n</think")).toBeUndefined();
  });
});

describe("the learned ratio", () => {
  /** A system message and a user message of 32,000 characters in all, which a reply reports as `promptTokens`. */
  const big = [
    { role: "system" as const, content: "s".repeat(2_000) },
    { role: "user" as const, content: "u".repeat(30_000) },
  ];
  const usageChunk = (promptTokens: number) =>
    event({ choices: [], usage: { prompt_tokens: promptTokens, completion_tokens: 1 } });

  test("a completed reply's prompt tokens teach its model's ratio, from the characters of every message", async () => {
    const access = routed("ratio-done", () => sse([delta("Hi", "stop"), usageChunk(10_000), "data: [DONE]\n\n"]));
    const support = new ProviderSupport();
    const outcome = await streamChat(access, {
      model: "m",
      messages: big,
      signal: new AbortController().signal,
      support,
      onContent: () => {},
      onReasoning: () => {},
    });
    expect(outcome).toEqual({ status: "done", usage: { prompt: 10_000, completion: 1 } });
    expect(support.ratio(access.provider, "m")).toBe(3.2);
    expect(support.ratio(access.provider, "other")).toBe(4);
  });

  test("a stopped or failed reply teaches nothing, whatever usage it carried", async () => {
    const support = new ProviderSupport();
    const controller = new AbortController();
    const stopped = routed("ratio-stopped", () => sse([usageChunk(10_000), delta("Hi")]));
    await streamChat(stopped, {
      model: "m",
      messages: big,
      signal: controller.signal,
      support,
      onContent: () => controller.abort(),
      onReasoning: () => {},
    });
    expect(support.ratio(stopped.provider, "m")).toBe(4);
    const ended = routed("ratio-ended", () => sse([usageChunk(10_000), delta("Hi")]));
    const outcome = await streamChat(ended, {
      model: "m",
      messages: big,
      signal: new AbortController().signal,
      support,
      onContent: () => {},
      onReasoning: () => {},
    });
    expect(outcome.status).toBe("failed");
    expect(support.ratio(ended.provider, "m")).toBe(4);
  });
});

describe("the API key in provider errors", () => {
  // [!]: No part of this key occurs in the placeholder, so its absence proves the replacement.
  const KEY = "sk-test-123";
  const PLACEHOLDER = "[API key]";

  async function chat(access: ProviderAccess, support = new ProviderSupport()) {
    return await streamChat(access, {
      model: "m",
      messages: [{ role: "user", content: "Hi" }],
      signal: new AbortController().signal,
      support,
      onContent: () => {},
      onReasoning: () => {},
    });
  }

  /** The error of a failed outcome or listing, after checking the key appears nowhere in it. */
  function keyless(result: ChatOutcome | ModelListing): ProviderError {
    if (!("error" in result)) throw new Error(`expected an error, got ${JSON.stringify(result)}`);
    const { error } = result;
    expect(JSON.stringify(error)).not.toContain(KEY);
    return error;
  }

  test("replaces every echo of the key in a rejection's detail", async () => {
    const access = routed(
      "key-429",
      () =>
        Response.json(
          { error: { message: `quota exceeded for Authorization: Bearer ${KEY} (key ${KEY})` } },
          { status: 429, headers: { "retry-after": "600" } },
        ),
      KEY,
    );
    expect(keyless(await chat(access))).toEqual({
      kind: "rejected",
      provider: "P-key-429",
      status: 429,
      detail: `quota exceeded for Authorization: Bearer ${PLACEHOLDER} (key ${PLACEHOLDER})`,
    });
  });

  for (const status of [400, 422]) {
    test(`replaces the key in the resend's rejection after a ${status} to the usage field`, async () => {
      let sent = 0;
      const access = routed(
        `key-field-${status}`,
        () => {
          const message = ++sent === 1 ? "unknown field" : "context too long";
          return Response.json({ error: { message: `${message}, key ${KEY}` } }, { status });
        },
        KEY,
      );
      expect(keyless(await chat(access))).toEqual({
        kind: "rejected",
        provider: `P-key-field-${status}`,
        status,
        detail: `context too long, key ${PLACEHOLDER}`,
      });
    });
  }

  test("replaces the key in a usage-field refusal kept because another request proved the field meanwhile", async () => {
    let sent = 0;
    const { support, handler } = fieldProvedWhileBodyArrives(`unknown field, key ${KEY}`, () => sent++);
    const access = routed("key-field-proved", handler, KEY);
    expect(keyless(await chat(access, support))).toEqual({
      kind: "rejected",
      provider: "P-key-field-proved",
      status: 400,
      detail: `unknown field, key ${PLACEHOLDER}`,
    });
    expect(sent).toBe(1);
  });

  test("replaces the key in a stream error event's message", async () => {
    const access = routed("key-error-event", () => sse([event({ error: { message: `bad key ${KEY}` } })]), KEY);
    expect(keyless(await chat(access))).toEqual({
      kind: "cutOff",
      provider: "P-key-error-event",
      reason: "providerError",
      cause: `bad key ${PLACEHOLDER}`,
    });
  });

  test("replaces the key in a malformed stream chunk", async () => {
    const access = routed("key-malformed", () => sse([`data: {not json ${KEY}\n\n`]), KEY);
    expect(keyless(await chat(access))).toEqual({
      kind: "cutOff",
      provider: "P-key-malformed",
      reason: "malformed",
      cause: `{not json ${PLACEHOLDER}`,
    });
  });

  test("replaces the key in a redirect's location", async () => {
    const access = routed(
      "key-redirect",
      () => new Response(null, { status: 302, headers: { location: `https://gateway.test/login?token=${KEY}` } }),
      KEY,
    );
    expect(keyless(await listModels(access))).toEqual({
      kind: "redirected",
      provider: "P-key-redirect",
      status: 302,
      location: `https://gateway.test/login?token=${PLACEHOLDER}`,
    });
  });

  test("replaces the key ignoring case in an unsupported encoding, which the client shows lowercased", async () => {
    const mixedKey = "sk-Test-123";
    const access = routed(
      "key-encoding",
      () => new Response("{}", { headers: { "content-encoding": "x-sk-test-123" } }),
      mixedKey,
    );
    const result = await listModels(access);
    expect(JSON.stringify(result).toLowerCase()).not.toContain(mixedKey.toLowerCase());
    expect(result).toEqual({
      ok: false,
      error: { kind: "invalidResponse", provider: "P-key-encoding", detail: "", encoding: `x-${PLACEHOLDER}` },
    });
  });

  test("replaces the key in a model list response that is not a model list", async () => {
    const access = routed("key-not-list", () => new Response(`<html>Bearer ${KEY}</html>`), KEY);
    expect(keyless(await listModels(access))).toEqual({
      kind: "invalidResponse",
      provider: "P-key-not-list",
      detail: `<html>Bearer ${PLACEHOLDER}</html>`,
    });
  });

  test("keeps the provider's name in an invalid-key error when it equals the key", async () => {
    routes.set("key-named", () => new Response("", { status: 401 }));
    const access: ProviderAccess = {
      provider: { name: KEY, baseUrl: `http://localhost:${server.port}/key-named/v1` },
      apiKey: KEY,
    };
    expect(await listModels(access)).toEqual({ ok: false, error: { kind: "invalidKey", provider: KEY, status: 401 } });
  });

  test("replaces the key before the display cut, so a key across the cut leaks none of its characters", async () => {
    const access = routed("key-straddle", () => new Response(`${"x".repeat(495)}${KEY}`, { status: 500 }), KEY);
    const error = keyless(await listModels(access));
    if (error.kind !== "rejected") throw new Error(`expected rejected, got ${JSON.stringify(error)}`);
    expect(error.detail).toBe(`${"x".repeat(495)}[API …`);
    expect(error.detail).toHaveLength(501);
    expect(error.detail).not.toContain("sk-");
  });

  test("cuts a near-limit body full of a one-character key to the display limit", async () => {
    const access = routed("key-flood", () => new Response("x".repeat(MODEL_LIST_MAX_BYTES - 1)), "x");
    expect(await listModels(access)).toEqual({
      ok: false,
      error: { kind: "invalidResponse", provider: "P-key-flood", detail: `${PLACEHOLDER.repeat(55)}[API …` },
    });
  });

  test("cuts the redacted text exactly as replacing every echo, then cutting, would", () => {
    const naive = (text: string, key: string | undefined) => {
      const replaced = key ? text.replaceAll(key, PLACEHOLDER) : text;
      return replaced.length > 500 ? `${replaced.slice(0, 500)}…` : replaced;
    };
    const keys = [undefined, "", "a", "aa", "ab", KEY];
    const pieces = ["a", "b", "aa", KEY, "x".repeat(37), "x".repeat(491)];
    // [>]: Seeded LCG, so a failure replays.
    let seed = 1;
    const next = (n: number) => {
      seed = (seed * 1_103_515_245 + 12_345) % 2 ** 31;
      return seed % n;
    };
    for (let round = 0; round < 2_000; round++) {
      let text = "";
      const parts = next(80);
      for (let i = 0; i < parts; i++) text += pieces[next(pieces.length)];
      for (const key of keys) expect(cutRedacted(text, key)).toBe(naive(text, key));
    }
  });

  test("cuts a long stream error event's message like any other provider detail", async () => {
    const access = routed("key-long-error-event", () => sse([event({ error: { message: "x".repeat(2_000) } })]));
    expect(await chat(access)).toEqual({
      status: "failed",
      error: {
        kind: "cutOff",
        provider: "P-key-long-error-event",
        reason: "providerError",
        cause: `${"x".repeat(500)}…`,
      },
    });
  });

  test.each([
    ["no key", "none", undefined],
    ["an empty key", "empty", ""],
    ["a key the text does not hold", "other", "sk-other-999"],
  ])("leaves the error as it was with %s", async (_, label, apiKey) => {
    const access = routed(
      `key-absent-${label}`,
      () => Response.json({ error: { message: `echo of ${KEY}` } }, { status: 500 }),
      apiKey,
    );
    const result = await listModels(access);
    expect(result).toEqual({
      ok: false,
      error: { kind: "rejected", provider: `P-key-absent-${label}`, status: 500, detail: `echo of ${KEY}` },
    });
    if (apiKey) expect(JSON.stringify(result)).not.toContain(apiKey);
  });
});

describe("native tool calls (ADR 0009)", () => {
  const access: ProviderAccess = {
    provider: { name: "Work", baseUrl: "http://localhost:11434/v1" },
    apiKey: undefined,
  };
  const tools = toolDefinitions(READ_TOOLS);
  const call = (pieces: Record<string, unknown>[], finish?: string) =>
    `data: ${JSON.stringify({ choices: [{ delta: { tool_calls: pieces }, ...(finish ? { finish_reason: finish } : {}) }] })}\n\n`;

  test("a request given tools carries them, and its messages carry a call and its result", () => {
    const messages: ChatMessage[] = [
      { role: "user", content: "Hi" },
      { role: "assistant", content: "", toolCall: { id: "c1", name: "read_file", arguments: '{"path":"a"}' } },
      { role: "tool", content: "text of a", toolCallId: "c1" },
    ];
    const body = JSON.parse(String(buildChatRequest(access, "m", messages, false, undefined, tools).body));
    expect(body.tools).toEqual(tools);
    expect(body.messages).toEqual([
      { role: "user", content: "Hi" },
      {
        role: "assistant",
        content: "",
        tool_calls: [{ id: "c1", type: "function", function: { name: "read_file", arguments: '{"path":"a"}' } }],
      },
      { role: "tool", tool_call_id: "c1", content: "text of a" },
    ]);
  });

  test("an empty tool list sends no tools key", () => {
    const body = JSON.parse(
      String(buildChatRequest(access, "m", [{ role: "user", content: "Hi" }], false, undefined, []).body),
    );
    expect("tools" in body).toBe(false);
  });

  async function stream(prefix: string, chunks: string[]) {
    const routedAccess = routed(prefix, () => sse(chunks));
    const content: string[] = [];
    const outcome = await streamChat(routedAccess, {
      model: "m",
      messages: [{ role: "user", content: "Hi" }],
      tools,
      signal: new AbortController().signal,
      support: new ProviderSupport(),
      onContent: (text) => content.push(text),
      onReasoning: () => {},
    });
    return { outcome, content: content.join(""), body: JSON.parse(received.get(prefix)!.body) };
  }

  test("puts the call of the lowest index together from pieces by index, whatever chunk they come in", async () => {
    const { outcome, content, body } = await stream("native-interleaved", [
      delta("Reading."),
      call([{ index: 1, id: "b", type: "function", function: { name: "search", arguments: '{"pattern"' } }]),
      call([
        { index: 0, id: "a", type: "function", function: { name: "read_file", arguments: '{"pa' } },
        { index: 1, function: { arguments: ':"y"}' } },
      ]),
      call([{ index: 0, function: { arguments: 'th":"x"}' } }], "tool_calls"),
      "data: [DONE]\n\n",
    ]);
    expect(body.tools).toEqual(tools);
    expect(content).toBe("Reading.");
    expect(outcome).toEqual({ status: "done", toolCall: { id: "a", name: "read_file", arguments: '{"path":"x"}' } });
  });

  test("gives a call sent without an id one of its own", async () => {
    const { outcome } = await stream("native-no-id", [
      call([{ index: 0, type: "function", function: { name: "read_file", arguments: '{"path":"x"}' } }], "tool_calls"),
      "data: [DONE]\n\n",
    ]);
    const toolCall = outcome.status === "done" ? outcome.toolCall : undefined;
    expect(toolCall?.id).toMatch(/^call_[0-9a-f]{32}$/);
    expect(toolCall).toMatchObject({ name: "read_file", arguments: '{"path":"x"}' });
  });

  test("without an index, a piece that names a call starts one, and one that does not continues the last", async () => {
    const { outcome } = await stream("native-no-index", [
      call([{ id: "a", function: { name: "read_file", arguments: '{"path":' } }]),
      call([{ function: { arguments: '"x"}' } }]),
      call([{ id: "b", function: { name: "search", arguments: '{"pattern":"y"}' } }], "tool_calls"),
      "data: [DONE]\n\n",
    ]);
    expect(outcome).toEqual({ status: "done", toolCall: { id: "a", name: "read_file", arguments: '{"path":"x"}' } });
  });

  test("an indexless call after one at the last safe integer cuts the reply off, never joining another call", async () => {
    const { outcome } = await stream("native-index-limit", [
      call([{ index: Number.MAX_SAFE_INTEGER, id: "a", function: { name: "read_file", arguments: "{}" } }]),
      call([{ id: "b", function: { name: "search", arguments: "{}" } }]),
      "data: [DONE]\n\n",
    ]);
    expect(outcome).toMatchObject({ status: "failed", error: { kind: "cutOff", reason: "malformed" } });
  });

  test("a piece whose name or id conflicts with its call's cuts the reply off as malformed", async () => {
    for (const piece of [
      { index: 0, function: { name: "write_file", arguments: "" } },
      { index: 0, id: "z", function: { arguments: "" } },
    ]) {
      const { outcome } = await stream(`native-conflict-${piece.id ?? "name"}`, [
        call([{ index: 0, id: "a", function: { name: "read_file", arguments: "{}" } }]),
        call([piece]),
        "data: [DONE]\n\n",
      ]);
      expect(outcome).toMatchObject({ status: "failed", error: { kind: "cutOff", reason: "malformed" } });
    }
  });

  test("a body request ignores tool_calls, even malformed ones, and keeps its answer", async () => {
    const prefix = "body-ignores-tool-calls";
    const bodyAccess = routed(prefix, () =>
      sse([
        delta("Answer"),
        `data: ${JSON.stringify({ choices: [{ delta: { tool_calls: "not an array" } }] })}\n\n`,
        call([{ index: 0, id: "a", function: { name: "read_file", arguments: "{}" } }], "stop"),
        "data: [DONE]\n\n",
      ]),
    );
    const parts: string[] = [];
    const outcome = await streamChat(bodyAccess, {
      model: "m",
      messages: [{ role: "user", content: "Hi" }],
      signal: new AbortController().signal,
      support: new ProviderSupport(),
      onContent: (text) => parts.push(text),
      onReasoning: () => {},
    });
    expect(outcome).toEqual({ status: "done" });
    expect(parts.join("")).toBe("Answer");
  });

  test("each piece costs toward the size cap, empty ones included", async () => {
    const empties = Array.from({ length: 64 }, (_, index) => ({ index, function: { arguments: "" } }));
    const chunks = Array.from({ length: Math.ceil(REPLY_MAX_LENGTH / (64 * 32)) + 1 }, () => call(empties));
    const { outcome } = await stream("native-empty-pieces", [...chunks, "data: [DONE]\n\n"]);
    expect(outcome).toMatchObject({ status: "failed", error: { kind: "cutOff", reason: "tooLarge" } });
  });

  test("marks a reply that ended on its output limit as truncated", async () => {
    const { outcome } = await stream("native-length", [
      call(
        [{ index: 0, id: "a", function: { name: "write_file", arguments: '{"path":"x","content":"abc' } }],
        "length",
      ),
      "data: [DONE]\n\n",
    ]);
    expect(outcome).toMatchObject({ status: "done", truncated: true });
  });

  test("counts call arguments toward the reply's size cap", async () => {
    const piece = "x".repeat(1024 * 1024);
    const pieces = Array.from({ length: Math.ceil(REPLY_MAX_LENGTH / piece.length) + 1 }, () =>
      call([{ index: 0, function: { arguments: piece } }]),
    );
    const { outcome } = await stream("native-too-large", [
      call([{ index: 0, id: "a", function: { name: "write_file", arguments: "" } }]),
      ...pieces,
      "data: [DONE]\n\n",
    ]);
    expect(outcome).toMatchObject({ status: "failed", error: { kind: "cutOff", reason: "tooLarge" } });
  });

  test("a tool_calls field that is not an array of pieces cuts the reply off as malformed", async () => {
    const { outcome } = await stream("native-malformed", [
      `data: ${JSON.stringify({ choices: [{ delta: { tool_calls: { index: 0 } } }] })}\n\n`,
      "data: [DONE]\n\n",
    ]);
    expect(outcome).toMatchObject({ status: "failed", error: { kind: "cutOff", reason: "malformed" } });
  });

  test("a resend without the usage field keeps the tools", async () => {
    let asked = 0;
    const prefix = "native-usage-refused";
    routes.set(prefix, () =>
      ++asked === 1
        ? Response.json({ error: { message: "unknown field" } }, { status: 400 })
        : sse([delta("ok", "stop"), "data: [DONE]\n\n"]),
    );
    const outcome = await streamChat(
      { provider: { name: "R", baseUrl: `http://localhost:${server.port}/${prefix}/v1` }, apiKey: undefined },
      {
        model: "m",
        messages: [{ role: "user", content: "Hi" }],
        tools,
        signal: new AbortController().signal,
        support: new ProviderSupport(),
        onContent: () => {},
        onReasoning: () => {},
      },
    );
    expect(outcome).toEqual({ status: "done" });
    const body = JSON.parse(received.get(prefix)!.body);
    expect(body).not.toHaveProperty("stream_options");
    expect(body.tools).toEqual(tools);
  });
});
