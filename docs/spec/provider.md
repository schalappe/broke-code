# Provider contract

This file specifies how broke-code talks to a provider: the HTTP contract, the settings, the API keys, and TLS.

- broke-code speaks one contract: streaming `POST /v1/chat/completions` and `GET /v1/models`. It covers the
  internal service and Ollama.
- Body tool calls by default: never send `tools` or read `tool_calls`, even to a provider that supports them (ADR
  0001). A provider entry with `"toolCalls": "native"` opts in to native tool calls (ADR 0009): an agent turn's
  requests to it carry `tools`, its history carries each call as `tool_calls` and each result as a `tool` message, and
  its replies' `tool_calls` are read. `"body"`, no field, or any other value is the default. The summary requests,
  the commit message, and "Edit selection" never carry `tools`, whatever the provider. A provider that refuses
  `tools` answers with an error the chat shows; the request is never resent without them. See "Native tool calls" in
  `docs/spec/harness.md`.
- Every chat completion request (a turn's requests, the summary requests of `/compact` and of automatic compaction,
  the commit message request, the "Edit selection" request, and so the eval bench's) has the body `model`, `messages`,
  `stream: true`, and two optional fields: `reasoning_effort`, below, and `stream_options: { include_usage: true }`,
  which asks the provider to report the reply's token counts (ADR 0001, addendum of 2026-11-13). `ProviderSupport`, one object for the chat, the commit message, and "Edit selection",
  remembers per model of a provider (the provider's name and base URL and the model's name together) whether the
  field is taken, in memory for the life of the extension host: unknown at the start, then accepts or refuses. A
  request to a model that refuses is built without the field; any other carries it. The same record keeps the
  model's characters per token, which a completed reply's `prompt_tokens` teach (`docs/spec/harness.md`, ADR 0006). A request with the field that
  gets a started stream (a 2xx status that passes the client's checks of the response, whatever happens later in the
  stream) makes the model "accepts", for good. A request with the field answered by HTTP 400 or 422, recognized by its
  status alone before the other checks, is sent once more without the field when at that moment the model is not
  "accepts" and the user has not stopped; that second send is a new request with its own deadline, and no reply text
  was delivered before it. If it gets a started stream while the model is still unknown, the model becomes "refuses",
  which lasts until a request with the field, built before then, gets a started stream. If it fails, its error is
  reported as any provider error and nothing changes; a Stop before its stream starts changes nothing either. Apart
  from the rate limit wait below, nothing else is sent twice: not another status, a network error, a 400 or 422 to a model that accepts, an error inside a
  stream, or a request built without the field. A refusal is never told apart by its wording: how the internal
  service words one is unknown. An edited base URL under the same name, and another model, start unknown. Docs and
  code call this a resend; Retry is the user's action.
- `reasoning_effort` is `low`, `medium`, or `high`, as picked in the reasoning effort picker of the message box, beside the mode, for the
  selected provider and model, and is absent on Default, the picker's first choice. The pick is remembered per
  provider name and model name in the workspace state, and a model without one is on Default. It applies to every
  request to that model from the chat panel, the commit message, and "Edit selection", from the next request on; the
  picker is disabled while a reply is in flight, like the model picker. A provider or model that refuses the field gets
  no resend without it: its error is shown as any provider error, and the user goes back to Default. A 400 or 422 to a
  request that also carries the usage field still gets the usage resend above, with the effort kept, so its second
  answer is the one shown. What the effort changes is the model's: vLLM passes it to the chat template, which some
  templates ignore, and Ollama maps it to its `think` option. The eval bench never sends it.
- A reply's reported usage is read from any chunk that carries a `usage` object, with or without choices, the last
  valid one winning, whether or not the request asked for it (a proxy may add it). It is kept when `prompt_tokens` and
  `completion_tokens` are both non-negative safe integers; a `usage` that is `null`, absent, or of another shape is
  ignored, never a malformed reply, and does not erase a valid one read before it. A reply that is stopped, cut, or
  failed reports none. The client's outcome of a completed reply carries it.
- Providers (name and base URL) live in the VS Code user settings only (`application` scope). A workspace
  `settings.json` must not override them, because keys are stored by provider name and a repository could
  otherwise point that name at its own URL. Each API key lives in `SecretStorage`, never in `settings.json`.
- One writer of `brokeCode.providers`: "broke-code: Add provider" (`broke-code.addProvider`, in the Command Palette,
  beside "Open provider settings" in the no-provider state, and under the skipped providers while a valid provider
  exists; without one, the empty state's button is the only one, maintainer decision). A Quick Pick offers
  "Ollama on this machine" (`ollama`, `http://localhost:11434/v1`, the empty key; never probed) and "Other
  OpenAI-compatible service", which asks the name, the base URL, then the key in a password box, no Back. A box
  accepts a value when `parseProviders`, given the user value plus the candidate entry, keeps it (`readCandidate`),
  each reason with a short message of its own; the key passes the shape check and may be empty. When a valid
  `ollama` exists, the preset writes nothing and selects it. On completion, in order: the key is stored under the
  name (`""` for no key, so no key prompt follows), then the entry `{ name, baseUrl }`, base URL as the parser
  normalizes it, is appended to the user value (`ConfigurationTarget.Global`); other entries, skipped ones and
  `caFile` included, keep their order and fields, and a value that is not an array becomes the one-entry array. Key
  first because keys are never deleted with their provider: a setting written first would send a removed provider's
  leftover key to a new URL of the same name. A failed key write is shown and writes no setting; a failed settings
  write is shown and deletes the key just stored. The entry is checked against the setting before the key is stored
  and again after, and the write appends to that second read, so a providers change made meanwhile (another window,
  a `settings.json` edit) is kept; an entry refused by then (its name taken) is shown and deletes the key, writing
  nothing. Accepted race: a change landing between that read and the write is overwritten, since settings have no
  compare-and-swap. Then the host applies the settings and selects the new provider,
  except while a reply is in flight. The flow runs in the API key dialog queue, so the missing-key prompt the settings
  write triggers runs after it and finds the key. Escape at any step writes nothing. Editing or removing a provider
  stays in `settings.json`.
- A status other than 2xx, 3xx, 401, and 403 shows "<provider> rejected the request (HTTP <status>)." for a 4xx, and
  "<provider> failed to answer the request (HTTP <status>)." for a 5xx, the provider failing (such as a gateway down)
  rather than refusing what was sent; both carry the body's `error.message`, else the raw body cut short, as detail.
- A provider error never repeats the API key it was sent with. Every error the client returns, from the model list
  or a chat reply, the rate limit and usage-field resends included, has each exact, case-sensitive occurrence of the
  request's non-empty key replaced by `[API key]`, in one left-to-right pass, in its provider and runtime text: a
  rejection's detail and body read failure, a redirect's location, an invalid response's detail and encoding, a
  cut-off reply's cause, an unreachable provider's cause, and a CA file failure's cause. The encoding, shown
  lowercased, matches the key ignoring case. The provider's name, base URL, status, and the other fixed values stay
  as they are, so "Set API key" still names the provider even when its name equals the key. The replacement runs
  before the 500-character cut of a rejection's detail, an invalid model list's detail, a redirect's location, a
  malformed chunk, and a stream error event's message, so a key across the cut leaks none of its characters. The
  placeholder is the same in every display language. Encoded forms of the key (URL-encoded, JSON-escaped, base64)
  and a key split by the 64 KiB cap on an error body are not replaced.
- The rate limit wait (`rateLimit.ts`): a chat completion request answered by HTTP 429, whatever sent it (a turn, a
  summary, the commit message, "Edit selection"), waits, then is sent again whole, with the very body the 429
  answered, the resend without the usage field included; no reply text was delivered before a 429, so nothing shows
  twice. The wait runs until the reset the provider names, plus one second for clock skew, read in order from the
  `Retry-After` header (whole seconds, counted from when the headers arrived, or an HTTP date in UTC in any of its
  three RFC 9110 forms, IMF-fixdate, RFC 850, or asctime, a two-digit year read as the latest year whose full date is
  at most 50 years after the response; any other value,
  a date that does not exist such as 31 February, or a day name that does not match its date included, is ignored),
  a reset time in the error body's `error.message` (else the raw body) with an explicit UTC zone and no offset after
  it ("Limit resets at: 2026-12-02 10:24:49 UTC", as LiteLLM-style gateways word it; a date that does not exist, or a
  zone such as "UTC+02:00", is ignored), and a delay there after "try again in", one or more amounts each followed
  by its unit, `h`, `m`, `s`, `ms`, `us` (or `µs`, or `μs`), or `ns`, as OpenAI writes Go durations ("Please try
  again in 6.5s", "in 1m0s", or "in 850ms"), ending the text or followed by closing punctuation, or a space, and no
  number (anything else, such as "in 1 minute", ".5s", "1m.5s", "1m-30s", or "1m 30 seconds", is ignored); a
  reset already past waits the second alone. A usable header alone schedules the resend: the body is then released
  unread, so one in an encoding broke-code cannot decode, or one that stalls, neither stops nor delays the wait.
  Without one, the body is read for its reset, and only a whole body gives one: a body cut at its size cap, in an
  encoding broke-code cannot decode, or unreadable names no reset. That read stops when the 5 minutes below run out,
  and the 429 is then reported with the body unread; once a reset could no longer allow a resend, the body is read
  only to report the 429, as any error's. Each 429 whose provider names no reset waits the next of 10, 20, 40, then
  80 seconds; a 429 that names one does not advance them. A request is never sent again later than 5 minutes after
  its first 429, whatever the waits, the time 429s take to arrive, and its resend without the usage field add up to:
  a wait that would end later is not started, nor is one whose length is not a number, and a resend that would still
  leave later (a wait that ended late because the Mac slept, or a usage-field refusal that arrived late) is not sent.
  The 5 minutes are measured on a steady clock that runs while the Mac sleeps and that setting the Mac's clock back
  does not stretch.
  The last 429 is then reported as any rejection, or as the encoding error when its body is in one broke-code cannot
  decode; a 429 whose body was released unread for its `Retry-After` is reported without detail.
  Stop (in the chat) or Cancel (on the progress notification) ends a wait at once, as a stop, and sends nothing more.
  While a wait holds a chat reply, the reply's "Waiting for the reply…" reads "<provider> limits the request rate.
  Sending again at <time>." with the seconds left beside it (`ChatState.rateLimit`, `docs/spec/chat-panel.md`). The
  commit message and "Edit selection" wait under their progress notification, which says nothing more. The model
  list request is never sent again: a 429 to it is reported at once. broke-code never paces requests before a 429,
  since the limit's window and size are the provider's and nothing reports them before it refuses.
- Requests never follow HTTP redirects; a redirect is reported as an error. Provider response bodies are read
  under size caps that cancel the download when exceeded. Responses may be compressed with gzip, deflate, or br;
  the caps count decoded bytes, and any other `Content-Encoding` is reported as an error.
- The API does not report a model's context size. The `brokeCode.contextSizes` user setting (`application` scope,
  read from `globalValue` like the providers) maps model names to sizes in tokens; a model absent from it, or with an
  entry that is not a positive integer, uses 32,768. While such a model is selected, the chat's header shows a "Set context size" link after the usage,
  whose tooltip reads "Unknown context size, using 32k": the host asks for the size in an input box and merges it into the user value of the
  setting. The header shows the next request's estimated size, as it would be sent (older tool results left out
  included, see `docs/spec/harness.md`), against the model's size. Its tooltip says "Estimated size of the next
  request", and, when the last chat request of the conversation shown reported usage, adds ". Last reply: {0} prompt
  tokens, {1} completion tokens", the numbers formatted like the line's (`docs/spec/harness.md`).
- Every provider request goes through Node's `http`/`https` modules. VS Code patches them in place in the
  extension host, adding its proxy support and, to requests without a `ca` option, the OS certificate store. A
  provider without a CA file sends no `ca`, so it trusts exactly what VS Code trusts.
- Each provider has an optional `caFile`: an absolute or `~/` path to a PEM file. It applies to that provider's
  requests only. Node's `ca` option replaces the default store, so the client passes
  `tls.getCACertificates("default")` (bundled roots and `NODE_EXTRA_CA_CERTS`), `tls.getCACertificates("system")`
  (the OS store, expired certificates dropped), and every certificate of the file together. A provider with a CA
  file always trusts the OS store, whatever VS Code's `http.systemCertificates` setting says. The file is read and
  checked with `X509Certificate` on every request, because Node ignores an invalid `ca` silently. A relative
  path, an unreadable file, or a file without a valid PEM certificate is reported naming the path, and no
  request is sent.
- Never disable certificate verification. Report a certificate failure (unknown issuer, self-signed, expired,
  hostname mismatch) as a certificate error with its code, never as a generic network error. Connection refused,
  DNS failures, and timeouts stay `unreachable`.
- A request gets 300 seconds from its start to the response headers, DNS, connect, and TLS included; past that it
  is `unreachable` and says it timed out. After the headers, 300 seconds without a byte cut the reply off, with a
  cause saying how long nothing came. Node `fetch` used the same 300-second limits.
