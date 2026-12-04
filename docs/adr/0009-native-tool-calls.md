---
status: accepted
---

# A provider may opt in to native tool calls; body tool calls stay the default

Decided by the maintainer (schalappe) on 2026-12-04. Amends ADR 0001, which rejected native tool calls, and lifts
"native or hybrid tool calling" from the v1 out-of-scope list.

The employer's internal service now lets its users try requests that carry the `tools` field and replies that carry
`tool_calls`. Body tool calls (ADR 0001) still work there and stay the measured path. Whether native calls do better
on the employer's models is not known: it depends on the model and on the tool parser the server runs, and nothing in
the eval measures it yet.

## Decision

- **One field per provider, opt-in.** A `brokeCode.providers` entry takes `"toolCalls": "native"`; without it, or with
  `"body"`, the provider gets body tool calls, byte for byte as before. Any other value reads as `"body"`, as an
  unreadable `caFile` reads as none. Per provider, not per model or global: it is the user's statement about how
  the server is set up, not a capability broke-code detects; a server's tool support depends on its parser and its
  chat template, per model, so a user turns it on for a provider whose models they checked.
- **One protocol per request, never a fallback.** A native request carries `tools` and the history in the native
  shape; its reply's `tool_calls` are read, its content never parsed for a body call. A body request is the one ADR
  0001 describes. A provider that refuses `tools` answers with an error the user sees, never resent without it: the
  user turned the field on, and a silent fallback would hide that it does nothing there. Hybrid parsing (native, then
  body calls in the text) stays rejected for ADR 0001's reason: two parsers on one reply.
- **The same tools, the same loop.** Each offered tool becomes one function whose parameters are an object of string
  properties, its `args` with their descriptions, the required ones listed, no other property. Everything after the
  call is read is shared: the step limit, approvals, modes (Plan included), `ask_user`, `load_skill`, and Code Mode's
  `run_script`, whose inner calls never reach the provider either way (ADR 0008). A send offers `run_script` in
  native mode under the same `brokeCode.codeMode` decision.
- **One call per reply, as in ADR 0001.** Only a request that sent `tools` reads `tool_calls`. The client puts each
  call together from its streamed pieces by their `index`, never by their place in a chunk; a piece without an
  `index` starts a call when it names one, else continues the last; a piece whose id or name conflicts with its
  call's makes the stream malformed. Every piece counts toward the reply's size cap before it is kept, with an
  overhead, so empty pieces cannot grow the buffer. The call of the lowest index runs; the others are dropped before
  the history and the chat see them, as body text after a call is. A reply that ends on its output limit (`finish_reason: "length"`) has no call that runs: its call is malformed,
  cut off. The request asks nothing about parallel calls: a
  server's support for `parallel_tool_calls` is unknown, and dropping works whatever it does.
- **Reading a call.** The arguments are a JSON object. A string value is taken as is; a safe integer only for a one-line
  argument (`start_line` written as a number), as its decimal text. Anything else, a boolean included, is refused:
  `write_file`'s content `false` must never become file text. A call is malformed, with a message for the model, when
  its name is no offered tool (a Plan-blocked tool gets the Plan message first, as a body call does), its arguments are no
  JSON object, a value is of another type, an argument is unknown, or a required one is missing. The malformed
  counter, its limit of three in a row, and the empty reply rule are shared.
- **The record.** The reply keeps the call as received, `toolCall: { id, name, arguments }`, `arguments` the raw text,
  an optional field, so the record stays at version 2 (ADR 0003). A read call also sets `call`, its range empty at the
  end of `content`: the content holds no call block to hide. A call with no `id` gets one made by the client, so its
  result can name it.
- **The history.** In a native request, a reply with a `toolCall` under a name the API takes (`[a-zA-Z0-9_-]`, 1 to
  64 characters) goes as an `assistant` message
  with its content, empty or not, and that one call, and its step (a script's whole group, ADR 0008) as a `tool`
  message naming the call's id, holding the result text, `Error: ` before it when the step failed. Arguments that are
  no JSON object go as `{}`: servers parse them to render the chat template. Ids are made unique in each request, a
  repeated one renamed alike on the call and its result: a server may find a result's call by searching the request
  for its id. A call with no step after it (stopped, cut by a reload) gets a `tool` message saying no result was
  recorded and the current state should be checked before the call is repeated (its effect may have landed), or the
  stopped script's result for `run_script`, since a call with no answer is refused by the API; it is written for the
  request only, never stored. A reply with no call, or with a call under a name the API would refuse, goes as an
  `assistant` message with its content alone, and its malformed step as a `user` message, as ADR 0001 says: the next
  request must never be refused for replaying it. Replies without `toolCall`, from
  a body request earlier in the conversation, go as ADR 0001 says. In a body request (another provider, or the summary
  request of `/compact`, which carries no `tools`), a native reply goes as body text: its content, then its call as a
  body call block, and its step as a `<tool_result>`. The context budget, left-out results, undo lines, and script
  groups apply alike; a left-out result keeps its role and id.
- **The prompt.** A native request's system prompt has no call format and no tool list, which `tools` carries; it
  keeps the role, Plan, the rules that do not describe the body format (one call per reply, wait for the result,
  answer without a call when done, paths), the tool rules, the skills, and the instruction files. The one count of
  a request, used by the left-out results, the send check, the header's estimate, and the ratio a reply teaches, adds
  the `tools` definitions and each call's name and arguments to the messages' text. The header estimates the
  selected provider's protocol, not the last send's, so switching providers near a full context never blocks a send
  that would fit.
- **Which requests are native.** Only an agent turn's request to a native provider carries `tools` and reads
  `tool_calls`, and only it skips the body cut of a streaming reply (`replyCut`), which would cut a native answer that
  quotes body calls. The summary request, the commit message, and "Edit selection" carry no `tools` whatever the
  provider. A resend without the usage field keeps the `tools`.

## Considered options

- **Native first, body calls as a fallback.** Rejected: ADR 0001's two parsers on one reply, and the fallback would
  hide which protocol worked.
- **A global setting.** Rejected: whether `tools` is taken is the server's, and a user may keep Ollama on body calls
  while trying the employer's service natively.
- **Running every call of a reply.** Rejected for now: it changes the one-call rule without eval evidence, and a
  reply's tool group (ADR 0008) holds one step of its own.
- **`tool_choice` and `parallel_tool_calls`.** Not sent: their support on the employer's service is unknown, and the
  defaults (`auto`, then dropping extra calls) need neither.

## Consequences

- Two request shapes, so two history shapes and two prompts to test. The parser rules of ADR 0001 apply to body
  requests only; a native call's reading is the server's tool parser's, then the rules above.
- While a native call's arguments stream, the chat shows nothing of them: they arrive whole with the reply's end.
- `bun run eval --native` runs the bench with native calls, so the two modes compare on the same scenarios. Until a
  measurement on the employer's models, body calls stay the default and the recommendation.
- An older build that opens a record with `toolCall` drops the field (ADR 0003): it resends the reply's content
  without its call and the step as a `<tool_result>`, a degraded but valid body history.
