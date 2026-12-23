# Harness

This file specifies the agent loop: the body tool calls, the tools, the approvals, the history sent to the model, Code Mode, the task list, and the context budget. ADR 0001, 0002, 0003, 0005, 0008, 0009, and 0010 in `docs/adr/` record the decisions behind it.

## Body tool calls

- Tool calls are XML tags in the reply text, with argument values written raw. Starting parsing rules: one
  call per reply, or a run of reads (below), calls inside code fences are ignored, a malformed call goes back to the model as a precise
  error, three malformed calls in a row stop the agent turn, and a reply with text but no call is the final answer. An
  empty reply (no text once trimmed, reasoning excluded) is no final answer: it is handled as a malformed call
  (maintainer decision, ADR 0001). Change these rules only on evidence from the eval (local Ollama, or a rented vLLM
  for the employer's models, #58).
- A run of reads (ADR 0001, 2026-12-23): a reply whose first call is `read_file`, `list_files`, or `search`
  (`READ_RUN_TOOLS`) runs up to 5 such calls (`MAX_READS_PER_REPLY`), in order, with only whitespace
  between their blocks: the first starts a line, the next ones may follow on the same line; each may have its own wrapper tag (`followingReads`). The run ends at the first
  other thing: prose, any other tool, a tool result the model wrote, a malformed call, or a sixth read. What follows
  is dropped before anything runs, with no message for the model, so a write after reads must be written again once
  the model has seen the results. A reply that starts with any other tool runs that one call alone. Native tool calls
  keep one call per reply.
- A call may sit inside a wrapper tag, `<tool_call>` or `<tool_code>` (`CALL_WRAPPERS`), as Gemma writes on vLLM: a
  wrapper starting a line outside code, whose content starts (after whitespace) with a known tool's opening tag, is
  that call, its block spanning the wrapper when the wrapper's closing tag follows the call after whitespace; the
  closing tag is optional. A wrapper around anything else stays "not a known tool" (ADR 0001, 2026-11-12).
- A tool result the model wrote itself (`<tool_result` then a space or `>`, starting a line, outside code; never itself
  a call-shaped block, `<tool_result>` included) before the reply's first call-shaped block, or in a reply with no
  call, makes the reply malformed (`forged`): the answer is cut where the result opens, so the chat and the history
  never hold the invented result, and the model gets a message saying only the extension writes results. Accepted
  cost: a final answer that quotes a raw result opening at a line start, outside code, is refused once.
- A malformed call keeps its block in the reply's `content`, and the reply records where (`malformedCall`, `{ start,
  end }`, the parser's range; an optional field of the assistant entry, so the record stays at version 2, ADR 0003,
  validated on load like `call`'s range). The chat shows that block as written, in the editor font with its line
  breaks, between the reply's text before and after it as Markdown. A forged result (cut away) and an empty reply have
  no block and no range; a reply saved before the field shows its block as Markdown, as before.
- A known tool's call ends at the `</tool_name>` after its last argument value, not at the first one. A value ends at
  the first `</argument>` that closes no `<argument>` opened inside the value and is followed by nothing but
  whitespace and then another argument tag of the tool or the call's closing tag: an inner `<argument>` …
  `</argument>` pair is kept, so a value can hold a whole example call. When the tags never balance, the value ends
  at the first `</argument>` so followed, pairs ignored; failing that, at the last `</argument>` before the next
  `</tool_name>`. A value may therefore hold `</write_file>`, `</content>`, other tools' tags, and code fences. Known
  cost, kept by maintainer decision: a value holding an unpaired `<argument>` pairs it with the real closing tag, so
  it runs on into the text after the call when that text holds `</argument>` then `</tool_name>`. The parser drops
  one leading and one trailing line break of a value that sits on its own lines (both or neither); an argument marked
  `oneLine` in its `ToolSpec` (each `path`, `cwd`, the `search` pattern, the `load_skill` name) loses every leading
  and trailing line break instead (ADR 0001, 2026-11-10). `write_file` then
  drops every trailing line break of its content (`\n` or `\r\n`) and ends the file with exactly one, of the kind its
  last line break is; content left empty writes an empty file. Accepted cost, by maintainer decision (ADR 0001):
  `write_file` cannot create a file ending with an empty line; `edit_file` can.
- The v1 tools are `read_file`, `list_files`, `search` (ripgrep), `write_file`, `edit_file`, `run_command`,
  `load_skill`, and `ask_user`.
- `read_file(path, start_line?, end_line?)` reads a file under the mention caps (binary or over 1 MiB refused whole; a
  PDF up to 32 MiB reads as its extracted text, cut at 1 MiB)
  and shows lines `start_line` to `end_line`, 1-based and inclusive, at most 2,000 of them (#100), fewer when the
  result would pass the result budget ("Context budget and summaries" below). Left out,
  `start_line` is 1 and `end_line` the last line; either may come alone, and an `end_line` past the end reads to it.
  Lines are counted as the 2,000-line cut counts them (`\n`, `\r\n`, and `\r` each end one; a final break ends the last
  line, not a new one), each kept with its break as written.
  - A read that shows the whole file is today's mention block, byte for byte: `@<path> (file, N lines)` and the fenced
    text. A read that shows part of it, by its range or by either cut, has the header
    `@<path> (file, lines A-B of T)` (`line A of T` for one line), `A` and `B` the lines shown and `T` the file's
    count. When the cut stopped before the line asked for (`end_line`, or the last line), the result ends with
    `[truncated: N more lines not shown; read on with start_line B+1]`, `N` the lines from `B+1` to that line; a range
    that ended where asked has no notice. When the first line asked for alone passes the budget, the result shows its
    start and says so, and names the line after it, so the model never reads the same line again for more:
    `[truncated: line A is cut after C of its L characters, and read_file cannot show the rest of it; N more lines not
    shown; read on with start_line A+1]`, without the last two parts when it is the last line asked for. Mentions,
    `load_skill`, and the reserved mentions keep `[truncated: N more lines not shown]`. `search` ends a cut result with
    `[truncated: N more lines not shown; narrow the search with a more precise pattern or a path]`, and `list_files`
    with `[truncated: N more lines not shown; to narrow the search, list a subfolder or use search]`.
  - Errors, as `error` results. Before any read: a value that, trimmed, is not digits only, at least 1, and a safe
    integer (`read_file: start_line "2,001" is not a whole number of 1 or more.`, the value cut like other excerpts);
    `end_line` before `start_line`. After the read: `start_line` past the last line, giving the line count
    (`read_file: big.log: start_line 3001 is past the last line; the file has 3000 lines.`); an empty file reads from
    line 1 as without a range and refuses a later `start_line` with 0 lines. A folder and every refusal of a path
    (missing, outside, binary, over 1 MiB, unreadable) answer as without a range.
  - A `.pdf` file reads as its PDF text, as a mention attaches it (`docs/spec/mentions.md`): its lines are the PDF
    text's, so a range reads pages by their `[page N of T]` lines, and a script's `read_file` gets the same text. The
    cut note of a PDF text that is not whole is never one of its lines, and names only the pages the PDF read did not
    keep whole, never the lines the 2,000-line cut or the budget leaves out, which its `start_line` notice counts on its own. The
    model reads it once per result, below
    the block (after the `start_line` notice when there is one), for a range too; a whole read's header also ends with
    `, truncated`. A script's text ends with the note as its own last line only when the lines read reach the text's
    last line, so parts read in turn and joined hold it once, where the text stops. A PDF
    read whole without selectable text is refused as such (`read_file: scan.pdf: the PDF has no selectable text, such
    as a scanned document; broke-code runs no text recognition.`); any other PDF that gives no text is `unreadable`
    with its cause (`read_file: broken.pdf: the path could not be read (the PDF is damaged or not a PDF).`). A loaded skill's PDF
    outside the workspace reads the same way. Stop ends the PDF read, waiting, loading, or running.
  - The chat's step row shows the range after the path as the model wrote it: `big.log 2001-4000`, `big.log 2001-`
    without `end_line`, `big.log 1-50` without `start_line`.
- `write_file` and `edit_file` refuse a path whose real path's name ends with `.pdf` (any case, a file named `.pdf`
  included), existing or new, all-ASCII included, since the read tools show a PDF as its text, never its bytes (`write_file: a.pdf: the path is a PDF file,
  which the read tools show as its text; the write tools do not change PDF files.`). The other checks come first, so
  a `.pdf` path that is a symlink, a folder, or outside the workspace is refused for that reason. A `.txt` file that
  starts with `%PDF` is text and stays writable.
- `edit_file` replaces exact text only, compared byte for byte, line endings included. If the text matches zero
  times or more than once (overlapping matches count), return an error to the model. Never guess the location.
- `ask_user(question, options?)` asks the user one question inside the turn (#142, #143). `question` comes first, may span
  several lines, and is trimmed. `options`, when given, holds one choice per line: each line is trimmed, blank lines
  are dropped, and a line equal to an earlier one is dropped. Before anything is asked, the call is an `error` result
  when the question is empty after trimming or longer than 2,000 characters, when more than 6 options remain, or when
  an option is longer than 200 characters. No parsing rule changes for it: an argument may already span several
  lines.
  - It asks through its run context with a request of its own beside the approval request,
    `ToolContext.requestAnswer({ question, options })`, which settles with the answer text or a cancellation. The
    answer gives the `ok` result `The user answered: <text>`; an abort of the turn's signal, also while the request is
    being made, cancels it without waiting for the request and gives the stopped error
    (`ask_user: stopped before it finished.`).
    A request that throws gives an `error` result saying the question could not be asked. The call is one tool step
    toward the step limit, like any call.
  - It changes nothing, so every mode offers it, Plan included, with its rule in the system prompt (System prompt,
    below).
  - `workspaceToolRunner` offers it only when its caller turns on its `offerAskUser` switch, a bare switch: unlike the
    command environment that offers `run_command`, it carries nothing, since the answer comes from the run context.
    The extension turns it on, and the controller answers the request with the user's answer from the chat
    (Approvals, below). The eval bench turns it on too, except in its baseline run without the tool, and answers each
    question by wrapping the run context, as it decides command approvals (`docs/eval.md`). With the switch off, the
    system prompt and the tool list are the ones before #142, and a model that writes an `ask_user` call gets the
    malformed-call result for a tool that is not known.

## Native tool calls

A provider whose entry sets `"toolCalls": "native"` gets native tool calls instead of body tool calls (ADR 0009). The
choice is read once per send, with the tools; everything after a call is read (the step limit, approvals, modes,
`ask_user`, `load_skill`, Code Mode and its inner calls, the malformed counter) is the same.

- The request carries `tools`: one function per offered tool (`toolDefinitions`), its parameters an object of string
  properties, one per argument with its description, the required ones listed, `additionalProperties: false`. No
  `tool_choice` and no `parallel_tool_calls`. Code Mode's `run_script` is one of them when the send offers it.
- The system prompt (`composeSystemPrompt(..., native)`) has no call format and no tool list. Its general rules are:
  call at most one tool per reply, wait for its result, answer without a call when the task is done, paths are
  relative to the workspace folder; the tool rules, the skills, and the instruction files follow as for body calls.
- The client reads `delta.tool_calls` only for a request that sent `tools`; a body request ignores the field, malformed
  or not. It puts each call together from its pieces by `index`, appending the `arguments`; a piece without an
  `index` starts a new call when it names one, else continues the call last added to. A piece whose `id` or `name`
  differs from its call's, or a new call past the safe integers, cuts the reply off as malformed. Every piece costs its id, name, and arguments plus 32
  characters toward `REPLY_MAX_LENGTH`, charged before it is kept. A call sent without an `id` gets
  `call_<32 hex digits>`. The answer is never parsed for body calls, and the stream is never cut by `replyCut`.
- The client reports the call of the lowest index only (`ChatOutcome.toolCall`); the others are dropped. The reply
  keeps it as `toolCall: { id, name, arguments }`, the raw arguments, and, when it is read, `call` with an empty
  range at the end of `content`; it is `streaming` from then on, as a body reply with a call is, even with no text.
- Reading the call (`readNativeReply`, then `readNativeCall`), in order: no call and an empty answer is the empty
  reply; no call and text is the final answer; a reply that ended with `finish_reason: "length"` has its call
  malformed, cut off, and nothing runs; in Plan, a call to a `PLAN_BLOCKED_TOOLS` tool gets the Plan step; a name that
  is no offered tool, arguments that are not a JSON object (empty text reads as `{}`), an unknown argument, a value
  that is not a string (a safe integer is taken for a one-line argument, as its decimal text), or a missing required
  argument is malformed, with a message listing the tool's arguments. A step's name is the call's name when it fits
  `[a-z][a-z0-9_]*`, else `unknown`.
- History of a native request (`toHistory` with `tools` in its budget): a reply whose `toolCall` name the API takes
  (`[a-zA-Z0-9_-]`, 1 to 64 characters, `isWireToolName`) goes as
  an `assistant` message with its content and `tool_calls` holding that call, its arguments replaced by `{}` when they
  are not a JSON object, and the step after it (a script's group as one step) as a `tool` message with its
  `tool_call_id`, holding the result text, `Error: ` before it when the step is `error` or `malformed`, and the undo
  lines as for body calls. Ids are made unique within the request (`_2`, `_3` after a repeated one), on the call and
  its result alike. A call with no step after it gets a `tool` message written for the request only: the stopped
  script's result for `run_script`, else `<tool>: no result was recorded for this call, which may have run all the
  same. Check the current state before you repeat it.` A reply with no call, or with a call under a name the API would
  refuse, goes as its content alone, and its step as a `user` `<tool_result>` message.
- History of a body request (another provider, or the summary request): a reply with a `toolCall` goes as its
  content, a blank line, then its call as a body call block (`bodyCallBlock`, or the raw arguments inside the tool's
  tag when it was not read), and its step as a `<tool_result>`, so a conversation can switch providers.
- The context budget counts the `tools` definitions' JSON text and each call's name and arguments
  (`estimateTokens`, `toHistory`, the header's estimate, and the ratio a reply teaches). A left-out result keeps its
  role and id. The header estimates the next request for the selected provider's protocol, from the tools,
  instruction files, skills, and mode of the last send (`requestShape`), so switching providers moves it at once.
- `bun run eval --native` plays the bench with native tool calls (`docs/eval.md`).

## Write tools, atomic writes, and recorded changes

- The write tools plan a change and never write; the host's applier writes it. The path resolves like a mention, a
  path that exists nowhere going to the first workspace folder that may hold it. The deepest existing folder above
  the file must resolve inside a workspace folder; missing folders are created at apply. The file itself must not
  be a symlink, and an existing one must be a UTF-8 text file within the read caps (binary or over 1 MiB refused, as
  for reads); content over 1 MiB is refused. The applier checks the path again and writes only when the file still
  holds the planned text (already holding the new text is a success, so applying twice is harmless).
- A write is atomic: the file holds its old text or the new one, never a mix or nothing, even after a crash. The new
  text goes to a temporary file `.<name>.broke-code-<random>.tmp` in the target's own folder (at most 226 bytes of
  the file name, cut between characters, so the name fits in 255 bytes), flushed to disk. For an existing file it is
  created readable by its owner only (`0600`); for a new file, with the default bits. A last check then reads the
  target again: its folder must still resolve to the same place inside the workspace, the target must not be a
  symlink, and it must still hold the planned text (or already the new text: a success). Only then does the
  temporary file get the old file's permission bits (`rwx` for owner, group, and others) and take its place:
  `rename(2)` over an existing file, `link(2)` for a new one, which fails rather than replace a file created meanwhile
  (refused as changed since planned). On any failure the file stays byte-identical and the temporary file is
  removed; when that removal fails, the result names the temporary file and its cause. The error result keeps the
  cause ("the file was not written (ENOSPC)"), and folders created for the write stay. Accepted costs: a hard link to the file keeps the old text; its owner, extended attributes, and ACLs
  are not kept; the folder must be writable; a crash before the swap, or a folder renamed during the write, leaves
  the temporary file behind. Residual races, accepted as for reads, since such a writer already runs with the user's
  rights: a write landing between the last read and the rename is overwritten (Node has no compare-and-swap on a
  path), and a missing parent folder swapped for a symlink out after the check makes `mkdir` create an empty folder
  outside before the write is refused.
- A recording applier (`recordingApplier`, opt-in: the extension wraps `fileApplier` in it, inside `approvalApplier`,
  recording into the turn's `ToolContext.changes`; the eval bench's `fileApplier` runs record nothing) wraps another and records each change written, told by the applier's `written` result, never by its
  text: a change that found the file already holding the new text (`alreadyWritten`), and a rejected, refused, or
  failed one, record nothing, since an undo could otherwise revert a change the turn never made, such as the user's
  own identical edit. A file is keyed by the real path of its folder plus its name, as the write resolved it, so two
  spellings of one file are one entry; the entry keeps the text before its first recorded write (or that it did not
  exist) and the text its last recorded write left. The set lives in memory only.
- `RecordedChanges.restore(roots, host)` handles each file on its own, in first-write order, with the workspace folders
  as they are then (their real paths). A file `host.hasUnsavedChanges` reports dirty in an editor is skipped
  (`unsaved`) before anything else. A file that still holds the text the writes left gets its original text back
  through the atomic write above (planned text: the written one), byte for byte, a BOM included, or is removed when
  the writes created it (`removeWorkspaceFile`); folders created for the writes stay. A file that already holds its
  original text, or is already gone when the writes created it, counts as `restored` or `removed`. Anything else is
  `skipped` and untouched: `changed` (other text, missing, a folder, no longer text), `symlink`, `outsideWorkspace`, or
  `failed` with the disk's cause (a technical failure, apart from the refusals). A temporary file the restoring write
  could not remove is named on the outcome (`leftover`). Restored and removed files leave the set; skipped ones stay,
  so a second run retries only them. Each file holds its old text or the written one at every moment, so running
  twice, or again after a crash halfway, damages nothing and reports the same files.
- `removeWorkspaceFile(roots, path, expected)` mirrors the write's last check: the folder resolves inside a workspace
  folder, the target is a regular file and not a symlink, the open handle is that file (device and inode), and it holds
  `expected` byte for byte; then the folder is checked to still lead where it did, and only then is the file unlinked.
  A missing file is `alreadyRemoved`, a success; other text is `changed`; a disk failure is `notRemoved` with its cause;
  the boundary's refusals are as for the write. Each refusal leaves the file as it is. Residual race, accepted as for
  the write: a write landing between the last read and the unlink is lost with the file.

### The error report of a written change

- The extension wraps the write tools' applier in `reportingApplier` (`src/core/errorReport.ts`): the `ok` result of a
  change that was written is followed by the errors VS Code reports for that file, severity error only. Example:

  ```text
  edit_file: replaced the passage in src/a.ts.
  New errors VS Code reports in this file since the change: 1
  src/a.ts:12:5 error Cannot find name 'total'. (ts)
  Errors already there before the change: 2
  ```

  Each line is written as `@problems` writes it, sorted by position, at most 20, then `[N more errors not shown]`. The
  last line shows only when there are such errors.
- New means not accounted for by the errors from before the write, one for one, never by line number, since a change
  moves the lines below it: matched first by message, source, and the text of the error's own line, then the rest by
  message and source. A created file has no errors from before, so all of its errors are new.
- When the errors from before the write are not known, none is called new: the lead line reads "Errors VS Code reports
  in this file (some may have been there before the change): N", and every error is listed under it.
- The host opens an existing file in the background before the approval request, never showing it, so the time the user
  takes to decide is time its language service has. Its language id decides how its errors are read, both before the
  write and after it, when the file is opened (again). Each of the two reads takes at most 2 seconds, and Stop ends it.
- TypeScript and JavaScript (`typescript`, `typescriptreact`, `javascript`, `javascriptreact`): asked for, since VS
  Code's TypeScript extension reports by itself only for files open in a tab. Its command `typescript.tsserverRequest`
  answers `syntacticDiagnosticsSync` and `semanticDiagnosticsSync` about the text the editor holds, with or without a
  tab. The write waits for the first answer; the second is asked for once the editor holds the new text. No answer
  before the write leaves those errors unknown; none after it gives no report. The extension disabled, a command that
  fails, or validation turned off in the settings (`js/ts.validate.enabled`, `typescript.validate.enable`,
  `javascript.validate.enable`) gives no report either. Only the TypeScript extension's own errors are listed, not
  another extension's, such as a linter's: waiting for one would cost each clean change the whole 2 seconds. Its style
  checks, such as an unused variable, are left out as the warnings the editor shows, unless
  `reportStyleChecksAsWarnings` is off.
- `plaintext`: no language service, so no wait and no report. Nor for a write that changes only line breaks, in any
  language: it adds no error.
- Every other language: the report depends on the language's extension, and some report only for files open in a tab, as
  VS Code's JSON extension does. The errors from before are known when VS Code already held a diagnostic for the file
  loaded with its planned text, or has reported on that text since, and nothing changed for 300 ms. The write waits for
  the file to open, never for these errors, so an auto-approved write of a file that was not open usually leaves them
  unknown, and so does the first error in a clean file its language service had no reason to report on. After the write,
  the report waits for a diagnostics change that comes while the editor holds the new text, then for 300 ms without
  another. A change from before the write never counts.
- The errors from before are read between Accept and the second check for unsaved changes, so text typed during that wait
  refuses the write, and Stop during it cancels the write.
- The report never says that a file is clean. With no new error, or when nothing came in time, the result is the tool's
  own text alone: nothing tells the two apart. Accepted costs, for the languages that are not asked: a write to a file
  whose language service reports nothing, such as a clean file that stays clean, takes the whole 2 seconds; and a
  service that answers after a faster one has gone quiet is missed.
- Accepted limits. In a language that is not asked, a document already open whose diagnostics have not caught up with a
  save made just before the change may make an old error read as new: requiring a fresh diagnostics change before each
  write would leave the errors from before unknown for nearly every write. A file written through a symlinked folder,
  whose document VS Code knows under its other path, gets no report.
- Stop during the wait after the write ends the turn as at any other moment of a call, its step dropped; the change is recorded before
  the wait, so "Undo changes" holds it. A host that fails is logged and adds nothing: a written change never becomes an
  error. A rejected, cancelled, refused, failed, or `alreadyWritten` change adds nothing.
- A write a script makes gets no report: its result is a value the script reads, whose shape must not change.
- The step row shows a write's own line counts, never the lines of its result, so the report does not change it. The
  tools' descriptions and the system prompt do not mention the report. The eval bench has no language service and no
  report; no eval was run for it.

## Workspace boundary

- The file tools (`read_file`, `list_files`, `search`, `write_file`, `edit_file`, and `load_skill`) act inside the open
  workspace only. `run_command` is not confined: its `cwd` must be a workspace folder, but an approved command runs
  with the user's rights and can read, change, or delete anything the user can, outside the workspace too; the
  approval is the only guard. In Full access, and for an always-run command, a command runs without a click inside the
  sandbox, which refuses its writes outside the workspace (see "Full access" and "Always run" below). The file tools' boundary has two exceptions, both read-only: the folder cut command
  outputs are saved in (see "Commands"), which the runner adds to the read-only roots of `read_file`, `list_files`, and
  `search` (`ReadToolOptions.commandOutputRoot`) and which counts as no skill, and the directories of skills loaded in
  the current conversation that lie outside the workspace (ADR 0003):
  - A skill is loaded when the conversation holds an `ok` `load_skill` step for its name, or a user entry whose
    `skill` is `loaded` (a `/<name>` message); an `error` step, a step dropped by Stop, a malformed call, and a
    `failed` user skill load nothing. Before each call the controller maps those names to folders through the current
    send's discovery (`ToolContext.skillRoots`, beside `ToolContext.skills`, the send's skills), so a load earlier in
    the turn counts at the next call, a reopened conversation keeps its loaded skills, and a skill gone since is no
    longer readable. The read roots come from the whole record, so a skill loaded before a summary (`/compact`) stays
    readable after it; `ToolContext.sentSkillRoots`, the same mapping over the entries the history sends
    (`sentEntries`: from the last `done` summary on, and the turn's message an automatic summary quotes), decides `load_skill`'s "already loaded" (`docs/spec/skills.md`).
  - `read_file`, `list_files`, and `search` also accept an absolute path inside a loaded skill's real folder, the path
    its load result gives. The shared read boundary (`readWorkspaceEntry`, `locateWorkspacePath`) takes the folders
    as read-only roots. An absolute path written inside one is read as written, never rerouted through a multi-root
    folder name (a folder named `/private` included). For a folder outside the workspace, the path must resolve inside
    the deepest loaded folder that holds it, symlinks resolved, and the open handle must match it by device and
    inode, as for workspace reads. A symlink out of it, into another loaded folder (its outer one included) or the
    workspace, is `outsideWorkspace`. The folder is matched by the real path discovery gave, never resolved again.
    `search` with a `path` in such a folder prints absolute paths.
  - Mentions never get the exception, and the write boundary never takes the read-only roots: a planned write into a
    skill folder outside the workspace is refused `outsideWorkspace`. A workspace skill's folder is ordinary
    workspace (maintainer decision): writable with approval, its symlinks may resolve anywhere in the workspace, and
    `search` prints its paths relative to the workspace.

## Approvals, modes, "Undo changes", and "Changed files"

- Approvals (ADR 0002):
  - Reads run without asking.
  - A tool asks through its run context: `ToolContext.requestApproval(request)` settles with Accept, Reject (with the
    reason typed, trimmed, left out when blank), or Cancel. While the request is open, the reply stays `streaming` and
    `ChatState.approval` holds `{ id, kind, tool, summary, cwd?, lines?, preview?, alwaysRun? }`; the chat renders the step row "waiting
    for your decision", for a write its line counts (`+N −M`, `lines`, as "Changed files" counts them) and Show change
    (when `preview`: its diff opened), Accept (Run for a command), Reject, and a reason field from that state alone, in
    one block, and never moves the focus when the request opens: from the message box, Shift+Tab reaches Reject, then
    Accept or Run, then "Always run" when offered, then the reason field, then Show change. Only the buttons (and the keys below, outside the field)
    decide: no key in the reason field does, Enter included, since a note typed there must never reject by habit. The
    webview's `approve { id }`, `reject { id, reason? }`, `alwaysRun { id }`,
    and `showChange { id }` are validated like the other messages, and a message for a request no longer open is
    ignored. One request at a time, since a call that asks runs alone in its reply.
  - A write that goes through keeps its line counts on its tool step (`lines`, an optional field of the entry; the
    record stays at version 2 and is validated on load, ADR 0003): only when the request was accepted, by the user or
    auto-approve, and the step's status is `ok`. Its row then says "ok, +N −M"; a write saved before the field shows
    "ok" alone. A `read_file` row counts the lines of the file it returned, read from its result's header ("(file, 3
    lines)", or "(file, lines 2-5 of 30)" as 4); other tools count their result's lines (`resultLineCount`), and so
    does a failed step.
  - The Command Palette has the same decisions, the keyboard path to the agent loop (`src/core/chatCommands.ts`):
    "broke-code: Accept the proposed change" (`broke-code.acceptChange`), "Run the proposed command"
    (`broke-code.runCommand`), "Reject the proposed change or command" (`broke-code.reject`, no reason), "Show the
    proposed change" (`broke-code.showChange`), "Stop the reply" (`broke-code.stop`), and "New chat"
    (`broke-code.newChat`). Each acts on the request open in the host's state, as its button does, and shows in the
    palette only when that button would: the host sets the context keys `broke-code.approval` (`write`, `command`, or
    `none`), `broke-code.replying`, and `broke-code.hasEntries` from each published state, a key only when its value
    changes. Accept acts on a write only and Run on a command only; a command with nothing to act on does nothing,
    since the palette may lag the state. None has a default keybinding; the user may bind them. ⌃⌘B runs "broke-code: Focus
    the message box" (`broke-code.focusChat`), the one default keybinding of the extension: it shows the chat and puts
    the focus in the message box through an empty draft of mode `focus` (`DraftInsert`), which changes no text, since
    the view's own "Focus on Chat View" focuses the webview and nothing inside it (seen live).
  - In the panel, a bare Escape in an empty message box while a reply is in flight stops it, as Stop does
    (`composerKeyAction`), unless a menu is open, which it closes instead; with text in the box it does nothing, so a
    draft, or a second Escape after a menu closed on a token, never stops a turn. Stop names the key in its tooltip and
    `aria-keyshortcuts`.
  - In the panel, ⌘Enter accepts or runs and ⌘Backspace rejects the request open (maintainer decision, 2026-11-13),
    handled by the webview, since only it knows which of its fields has the focus: with no other modifier, not
    repeated, not while composing (IME), and only while the focus is not in a field holding text (the message box
    left empty counts as empty, since the focus rests there while a request waits, and hands the two keys on instead
    of treating ⌘Enter as Enter; in the reason field the keys keep their editing meaning, and with a draft in the
    message box ⌘Enter sends or queues it as Enter does). A key clicks the decision block's own button, so a rejection carries the
    reason typed. The buttons name their key in their tooltip and `aria-keyshortcuts`, and a dim line under them says
    the keys in words ("⌘Enter accepts, ⌘Backspace rejects"), hidden from screen readers, which read the attribute. Accepted risk: ⌘Enter in an
    empty message box while a request is open accepts it.
  - The run context carries a second kind of request beside it, `ToolContext.requestAnswer`, the question of
    `ask_user` (Body tool calls, above; ADR 0002, addenda of 2026-11-13). It approves nothing: it brings back the
    user's answer as text, and an abort of the turn cancels it like an approval request.
    - While the question is open, the reply stays `streaming` and `ChatState.question` holds
      `{ id, question, options }`: the question in full and the options the tool kept, in the model's order, maybe
      none. At most one request is open at a time, an approval or a question, and both take their ids from one
      counter: a second request made while one is open is refused (`requestAnswer` and `requestApproval` reject, and
      the tool reports it as an `error` result), and the open one stays.
    - The chat renders the question from that state alone ("The question block" in `docs/spec/chat-panel.md`). The
      webview's `answer { id, text }` is validated like the other messages: the text is trimmed, and the message is
      dropped when the id is not a request id, or when the text is not a string, is empty after trimming, or is longer
      than 4,000 UTF-16 units after trimming (`MAX_ANSWER_LENGTH`). An option is at most 200 characters, so an option
      click always passes. `ChatController.answer(id, text)` settles the question with that text, and ignores an
      answer whose id is not the open question's, a second answer included.
    - A message sent from the message box meanwhile is queued, as during an approval; it never answers the question.
    - Stop, New chat, opening or deleting a conversation, and deactivation cancel the question as they cancel an
      approval: the state is cleared at once and the reply ends `stopped`, with no step. An open question is never
      saved: a record saved meanwhile holds the reply in flight with its call, and reloads `stopped`. When the view is
      hidden and shown again, the question is still open, from the state.
    - A question raises no notification (#101 covers approval requests and turn ends only).
  - `ChatState.callRunning` says when the call of the reply in flight actually runs. A tool that may ask declares it
    (`ToolSpec.asks`: `run_command`, `write_file`, `edit_file`, `ask_user`). Its call shows with `callRunning` false,
    since the request opens after it; `callRunning` turns true only in the update that closes an approval accepted, or
    when the mode accepts a write or a command at once, and stays false while a request is open and after Reject, Cancel (Stop), or an
    answer. A tool that never asks runs as its call shows: `callRunning` is true in that same update. It is false
    again from the update in which the call ends: its step lands, or the reply settles.
  - A write opens the native VS Code diff editor beside the chat, titled with the path: the planned `before` text on
    the left (empty for a new file), the proposed text on the right, both from a content provider. Accept writes with
    the atomic applier below, never through `WorkspaceEdit`; the diff tab closes on Accept, Reject, and Cancel. Closing
    the tab by hand changes nothing: the request stays open, and Accept and Reject still work. Show change runs the
    same diff command on the same two URIs, whose texts the content provider holds until the request ends, so it
    brings the open diff to the front, or opens it again once closed, the focus kept in the chat; one that fails is
    logged and the request stays open. Show change for a request no longer open does nothing. A file
    open in an editor with unsaved changes is refused before the request and again right before the write, with
    auto-approve too, as an `error` result saying so; a file changed on disk since the plan is refused by the
    applier's planned-text check.
  - A rejection goes back to the model as an `error` tool result: "The user rejected this change." ("The user rejected
    this command." for a command), then the reason on its own line when given. It is a tool step like any other and counts toward the step limit. The step records how it
    was approved (`approval`: `accepted`, `rejected`, or `auto`), and the row says "rejected by you" in the full
    foreground (the user's own decision, not a failure, but not dim, since the reply after it may claim the change),
    or, for `auto`, "auto-approved" before the status ("auto-approved, ok, +4 −1", "auto-approved, exit code 0, 4
    lines"): a write in Auto-edit or Full access, a command in Full access or always run. An answered `ask_user` row says "you answered". The reason typed, or the answer given
    (`stepNote`), shows on a line of its own under the row, wrapped, open or closed.
  - Stop, New chat, opening another conversation, deleting the one shown, and deactivation cancel the open request:
    the diff tab closes, nothing is written, the reply ends `stopped`. An open request is never saved; a record saved
    while one waits reloads `stopped` by the in-flight rule of `docs/spec/conversations.md`.
  - `run_command` waits for a click outside Full access, unless it is always run (below): it asks with a request of kind
    `command`, its summary the whole command and its `cwd` the real path of the folder it runs in,
    which the step row shows whole, line breaks kept, with the `cwd` when given ("in <cwd>"), "Always run" when offered,
    Run, and Reject. Nothing runs before the user clicks Run or "Always run", and Run approves this one run: the command
    runs once. The request also holds the `cwd` as the model named it (`namedCwd`, shown as `ChatState.approval.cwd`),
    so the row of a script's command shows its folder too.
  - `brokeCode.mode` (string, `ask`, `autoEdit`, or `fullAccess`, default `ask`, `application` scope, read from
    `globalValue` like the providers; any other value is `ask`) is read at each approval request, in the controller
    only (`askApproval`): Auto-edit and Full access accept writes at once, without a diff; Full access also answers
    commands without a click (below). A tool never reads it.
  - Full access (ADR 0002, addendum of 2026-11-16). A command request is first matched against the denied commands
    (`deniedEntry`, `src/core/fullAccess.ts`): the built-in `DEFAULT_DENIED_COMMANDS` (`sudo`, `su`, `doas`, `open`,
    `osascript`, `launchctl`, `defaults`, `security`, `crontab`, `diskutil`, `shutdown`, `reboot`, `halt`,
    `git push --force`, `git push -f`, `git reset --hard`, `git clean`), then each string of the user value of
    `brokeCode.deniedCommands` (array, `application` scope, `globalValue` only; it adds entries and never removes a
    built-in one), read at each command. The command is split into simple commands at `;`, `&`, `|`, newlines,
    parentheses, braces, backticks, and `$(`; in each, quotes are dropped, leading `NAME=value` words, the wrappers
    `env`, `command`, `exec`, `nohup`, `time`, `nice`, `xargs`, and `builtin`, and a wrapper's flags are skipped, and
    the program is compared by its file name. An entry is a program, the words after it up to the first one starting
    with `-`, then flags. It matches a simple command with that program whose later words hold the entry's words in
    order, other words between them allowed (`git -C app reset --hard` matches `git reset --hard`), and each of its
    flags anywhere after the program. A false match only refuses the command. A match is the decision `deny` with the
    entry: no request opens, nothing runs, the step records no approval, and the model gets `run_command: This command
    matches "<entry>", which the user's denied commands forbid in Full access mode. Nothing ran. Do it another way, or
    ask the user to run it themselves.` Any other command is accepted at once with `sandbox` (step approval `auto`),
    and `runCommandTool` runs it under `/usr/bin/sandbox-exec` (`sandboxedEnv`): everything allowed but a write
    outside the real path of each workspace folder, `/private/tmp`, `/private/var/folders`, `/dev`,
    `~/Library/Caches`, `~/.cache`, and the package caches `~/.bun/install/cache`, `~/.npm`, `~/.cargo/registry`, `~/.cargo/git`, `~/go/pkg/mod`, `~/.gradle/caches`, and `~/.m2/repository` (`HOME_WRITABLE`, caches only, never a folder of installed programs), the folders passed as `-D` parameters, never spliced into the profile. Reads
    and the network stay open. An `error` result of a sandboxed command ends with a line saying it ran in the sandbox
    and that a write elsewhere fails with "Operation not permitted". A command accepted by Run never runs in the
    sandbox. The denied commands only catch a known command early: a command can be spelled to slip past a word
    match, so the sandbox is the guard. Known gaps, accepted: a process the command asks another one to start (Apple
    Events, LaunchServices, `cfprefsd`) runs outside the sandbox, which is why `open`, `osascript`, `launchctl`, and
    `defaults` are denied, and writes inside the workspace, `.git` included, are not confined.
  - Always run (ADR 0002, addendum of 2026-12-23; `src/core/alwaysRun.ts`). In Ask and Auto-edit, a command request no
    denied command matches carries `ChatState.approval.alwaysRun`, and the chat then shows "Always run" beside Run and
    Reject. The click posts `alwaysRun { id }`. `ChatController.alwaysRun` decides again when the message arrives: for a
    request no longer open, a write, or a command denied by then, nothing runs, nothing is remembered, and an open
    request stays open, without the action. Otherwise the command runs at once, accepted with `sandbox` (step approval
    `accepted`), and the pair of its exact text and its folder's real path is remembered for the workspace.
    - A later request with the same pair is accepted at once with `sandbox` (step approval `auto`), with no request and
      no notification, a script's command included. Both values compare with strict equality: another space, argument, or
      folder asks. The denied commands are read at each request, so a remembered command the user denies later asks
      again. Full access and Plan never read the entries.
    - The runs use the sandbox of Full access, and an `error` result ends with the same line. ⌘Enter and "Run the
      proposed command" stay Run, once, outside the sandbox; "Always run" has no key.
    - The entries, `{ command, cwd }`, are in the workspace memento under `brokeCode.alwaysRun`, never in a settings
      file. A value or an entry of another shape is no entry. At most 50 are kept (`MAX_ALWAYS_RUN`): one more drops the
      oldest. A failed save is logged and shown as an error notification that says the command runs this once and was not
      remembered; the list is put back in the memento's memory as it was before, a dropped oldest entry included, so the
      next request asks. A failed removal puts it back too.
    - Saves and removals run one after the other. The clicked run waits for none of them; a later command request is
      decided only once those pending have ended (`alwaysRunSettled`), since the memento shows an entry whose write may
      still fail. Stop during that wait cancels the request.
    - "broke-code: Manage always-run commands" (`broke-code.manageAlwaysRun`, `manageAlwaysRun`) lists the entries in a
      Quick Pick, the command then its folder, and removes the picked ones. With no entry, a notification says so; a
      failure shows as an error notification.
  - The mode selector shows and writes that setting (#79), and offers Plan (#80, ADR 0005, below). `ChatState.mode` is
    the mode the setting holds, read from the user value by `ChatController.modeChanged`, which the host calls at activation
    (the state says `ask` before) and on each change of the setting (the configuration listener), and after each pick. A pick posts `setMode
    { mode }`, validated like the other messages (an unknown mode is dropped); `ChatController.setMode` ignores it while
    a reply is in flight or an earlier pick's settings write is pending, writes nothing when the setting already holds that mode, and otherwise writes the user value
    (`ConfigurationTarget.Global`) through the `writeSettingMode` port. The selector is controlled by the state,
    so it follows the setting, not the click: a failed write is logged and shown as an error notification, and the
    mode stays the one the setting holds. A user setting: Auto-edit or Full access in one window applies to every window. One pick
    at a time: while its settings write is pending, `ChatState.modePending` is true, and the selector and Send are
    disabled (Enter and the built-in `/new`, `/model`, and `/compact` too, through the composer's one "Send would act" check), as
    while a reply is in flight; the controller ignores `setMode` meanwhile and returns a `send`'s text to the box (see
    "Queued messages" in `docs/spec/chat-panel.md`), so no turn starts on a mode about to change. A Plan pick writes no setting and never pends. Navigation (New chat, open, delete) is unaffected.
    The selector is disabled while a reply is in flight or a mode change is being written, like the pickers, and sits after the message box in the DOM, so
    Shift+Tab from the message box still reaches an open request's controls first. The conversation record and the
    eval bench know nothing of the mode; the system prompt knows only Plan.
  - Plan (#80, ADR 0005): `ChatState.mode` is `plan` while the workspace memento key `brokeCode.plan` is `true`, a key
    of its own, since `brokeCode.lastChoice` is rewritten whole and cleared without a provider. The controller reads it
    at construction (restored at each window load, kept across provider changes) and Plan wins over the setting while
    on: a change of the setting elsewhere leaves the selector on Plan. `setMode { mode: "plan" }` writes no setting;
    it sets the key. Leaving Plan for another mode writes the setting first, only when its value must change, and
    clears the key only once that write succeeded: a failed write keeps Plan and is shown as for the other modes
    (`failed`). A failed memento write is logged only, as for `brokeCode.lastChoice`: Plan applies for the session
    and is lost at the next load. Plan is not part of a conversation: reopening one changes no mode. While leaving Plan
    writes the setting, the mode change is pending as above, and no send or other pick is taken.
  - Leaving Plan from a plan's answer (#102, ADR 0005, addendum of 2026-11-13): `ChatState.settingMode` is always
    present and names the mode the setting holds, `ask`, `autoEdit`, or `fullAccess`, whatever `mode` says; `modeChanged` reads both,
    so it follows each change of the setting while Plan is on. `ChatController.implementPlan(shown, label)` is the
    second way out of Plan: it clears the Plan key without writing `brokeCode.mode`, so nothing pends
    and the mode becomes the one the setting holds, then starts an ordinary turn (`TurnStart` `continue`) whose user
    entry shows `label` and whose model text is `IMPLEMENT_PLAN_TEXT` (`Implement the plan above.`), with no mention
    and the provider, model, and limits of that moment. Writes of that turn follow the setting as it stands when each
    runs. It acts only when the entries shown are the conversation's (`ShownEntries`), Plan is on, `mayStartTurn`
    passes, and `hasFinalAnswer(entries)` holds; otherwise it does nothing: Plan stays on and nothing is sent. A
    failed memento write is logged only: Plan is still left for the session and the send goes. Plan stays left when
    the turn fails. The button and the predicate are specified in `docs/spec/chat-panel.md`.
  - "Undo changes" (#93, ADR 0002, 2026-11-12): neither the editor's Undo nor Local History sees an accepted write,
    which goes to disk outside the editor, so the chat offers the way back. Each agent turn gets a `RecordedChanges`
    (`ToolContext.changes`, set per call like `requestApproval`); the host's applier records into it. The controller
    holds one turn (`heldTurn`): the latest turn of the conversation shown that wrote a file, the turn becoming held at
    its first recorded write, in place of the one held so far; a turn that writes nothing (Plan, a rejection, reads
    only) leaves the held one as it is. A write lands even after Stop (Stop does not wait for a running write; its
    step is dropped) and is still held while its turn is the latest of the conversation shown (`lastTurn`); New chat,
    opening another conversation, and deleting the one shown (`show`) drop the held turn, its outcome, and `lastTurn`,
    so a write landing after that is not held. Memory only: the original texts are never saved, never in `ChatState`
    (the whole state is posted at each delta), and lost at a window reload. Without the `undo` port (`UndoHost`: the
    workspace roots and the write approval's `hasUnsavedChanges`), as in the eval bench, nothing is held.
    `ChatState.undo` holds, derived at each emit: `reply`, the index in `entries` of the held turn's last reply (the
    entry its turn ended on, summary or not, whatever its status), while it has files left and no reply is in flight;
    `ranCommand`, the user ran one of its commands (Run clicked), which the panel says no undo reverts; `running`; and
    `outcome`, `{ reply, files }`, each `UndoneFile` named as the file index writes it (`workspacePath` over the real
    roots, else the model's spelling). The webview's `undoChanges` is validated like `newChat`; `undoChanges()` ignores
    it while a reply is in flight, while an undo runs, or when no button shows. It clears the outcome, sets `running`,
    and runs in the navigation queue, so New chat, open, and delete asked meanwhile wait for it; `RecordedChanges.restore`
    then runs over the roots as they are, restored and removed files leave the held turn, skipped ones stay for the next
    click, and once none is left the turn is no longer held and the button goes. While it runs, `mayStartTurn` refuses a
    turn (a `send` goes back to the box, `/compact` and the queue wait) and the composer's "Send would act" check is
    false. The outcome is cleared by the next send, the next undo, and a change of the conversation shown. An undo that
    throws despite its contract (a bug) is logged with its stack and shown as an error block under the reply, its
    message as detail (`outcome.error`), with the files restored or removed before it (those that left the set, as
    restored, or removed when the writes created them); the files left stay held, so the button stays and retries
    them, and Send is unlocked. Restore per file, the button for every end status, and skipped files retryable are
    maintainer decisions (#69).
  - Undone steps (#94): each write step is tied, when it is recorded, to the file its write recorded (`onRecord`
    reports the `RecordedFile`; the turn keeps the steps by real path), never by resolving its `path` argument again;
    a write recorded without a step (it landed after Stop) ties none. After the restore, every step of a file that left
    the held turn (restored or removed) gets `undone: true`; a skipped file's steps stay unmarked until a later undo
    puts it back. Only the held turn's steps are marked: an earlier turn's writes to the same file are not. An
    `alreadyWritten` result records nothing and is never marked. The record is then saved, after the restore and
    before the outcome shows, so the mark never claims a change is gone before the file is back; a crash between the
    restore and the save leaves the steps unmarked (accepted: the held turn is memory only, so nothing retries it),
    and marking again is harmless. The step row says "undone" before its status, its size unchanged (the line
    the model gets is not part of the step's text), also inside a folded turn, whose row counts are unchanged.
  - "Changed files" (#99, ADR 0002, 2026-11-12): the held turn's files, as rows under the reply `ChatState.undo.reply`
    names, so the list shows exactly when "Undo changes" does (never during a reply, never while nothing is held) and
    has no state of its own: it follows the held turn's lifetime above (replaced by a later turn's first write, dropped
    by New chat, open, delete, Retry, Edit's send, and a window reload; after an undo, restored and removed files leave
    it and skipped ones stay). `ChatState.changedFiles` holds one `ChangedFile { path, kind, added, removed }` per file
    still held, in the order of its first write, empty whenever `undo.reply` is absent: `path` as the file index
    writes it (`workspacePath` over the real roots, else the model's spelling, as the undo's outcome names a file),
    `kind` `created` (its original is `undefined`) or `edited`. The rows are named when the held turn records a write
    (`nameRows`: the real roots are async, so not at each emit; a naming overtaken by a later one is dropped) and
    filtered at each emit to the files still held. No file text reaches `ChatState` or the record, and the record is
    unchanged. Plan writes nothing, so it never shows the list; writes made by commands are not listed, and the hint
    under "Undo changes" says "Commands this turn ran are not listed or undone." when the turn ran one.
  - Line counts (`lineDiffCount`, `src/core/lineDiff.ts`): the line diff between the file's text before the turn
    and the text its last recorded write left, never the disk. A line is the text up to and including its line break,
    the last one maybe without, compared byte for byte, so a changed line ending and a changed final line break each
    count as one line removed and one added; a created file is `+N −0`; an empty created file, and a file edited back
    to its first text, are `+0 −0` and still listed. The counts are those of a minimal line diff (Myers' forward pass
    over the lines left after the common first and last lines), computed once per recorded write (cached by
    `RecordedFile` identity), never at each state update. Work bound: `LINE_DIFF_WORK_LIMIT`, 4 million steps (one
    per diagonal visited and per line matched), tens of milliseconds, enough for a minimal diff of up to about 2,800
    changed lines whatever the file's size; two 1 MiB texts can hold a million lines each, which would otherwise take
    minutes. Past it the lines left after the common first and last lines count as all removed and all added: still
    a true diff, no longer the smallest.
  - A row's diff: the webview's `openChangeDiff { path }` carries the row's displayed path, validated as a non-empty
    string within `MAX_MENTION_PATH_LENGTH`; `ChatController.openChangeDiff` opens the first row shown under that path
    through the `changeDiffs` port (`ChangeDiffHost`, beside `UndoHost`) with its file's text before the turn
    (`HeldFileDiff { path, realPath, original }`, `original` `undefined` for a created file), and does nothing for a
    path no longer shown or without the port (tests, the eval bench: the rows still show). The port
    (`TurnDiffs`, `src/core/turnDiffs.ts`, over the editor the host wires in `src/extension/turnDiffs.ts`) opens VS Code's diff editor beside the chat, the focus kept in the panel, titled
    "<path> (changes of this turn)": on the left the text before the turn, read-only, from a content provider on
    `BEFORE_TURN_SCHEME` (empty for a created file); on the right the real file, so it shows what the file holds now,
    unsaved editor changes included, and a hand edit since the turn shows what an undo would skip. A file no longer on
    disk opens no diff: an error notification says so. A diff editor that fails to open is shown as an error
    notification. A row's diff tab lives as long as its row: the controller tells the port to close the diffs of the
    files that left the held turn (put back by an undo, or the turn no longer held), checked at each emit, the one
    place every such change passes; the host closes them by their left side (`closeTurnDiffs`), and closes every one
    at deactivation, so a reloaded window never restores one with an empty left side. A close also cancels an open
    still in flight for that file: one closed during its existence check opens nothing and shows no error, and one
    closed while the diff editor opens closes the tab it opened once it is open, so no tab outlives its row.

## Commands

- The system prompt's `run_command` rule, shown only when the tool is offered, also says that one command covers a
  whole folder tree in one step where `list_files` takes one per folder: Qwen 3.8 on vLLM otherwise walked `logs/`
  folder by folder until the step limit (#120).
- `run_command(command, cwd?)` runs `<shell> -c <command>` in a hidden child process, no login shell, the shell being
  `vscode.env.shell`, else `$SHELL`, else `/bin/sh`. `cwd` resolves like a read tool's path and must be an existing
  folder inside the workspace; left out, the command runs in the first workspace folder. Without a workspace folder,
  an empty command, or a refused `cwd`, the call is an `error` before any approval. The child is spawned `detached`, so
  it leads a process group of its own, with stdin closed (`ignore`, so a read gets end of file at once) and the host's
  environment.
  - The result's first line is `exit code N`, `killed by <signal>`, or `stopped after N seconds`, then a `stdout:` and
    a `stderr:` section (`stdout: (empty)` when nothing came), each cut on its own when over its caps (below). It is
    `ok` only on exit code 0; a non-zero code, a signal, a timeout, a spawn failure, and a rejection are `error`. The
    step row shows the command, then the exit code (or signal, or timeout) and the result's line count, "auto-approved" before
    them when it ran without a click.
  - A stream within 2,000 lines and 1 MiB shows whole. Over either, its first 500 and last 1,500 lines show, with one
    line between them (`CapturedOutput`, `commandOutput.ts`): `[truncated: N lines left out here]`, or, over 1 MiB,
    `[truncated: N lines left out or cut here]`, since a long line at the cut may show in part. Over 1 MiB, only the
    first 256 KiB and a rolling last 768 KiB are kept, less a few bytes at the cut, both cut between UTF-8 characters,
    so fewer lines may show. Memory stays at 1 MiB per stream whatever the command writes.
  - The whole result also stays within the result budget ("Context budget and summaries" below). The shorter of the two
    sections takes at most half of the room (`outputSections`), the other what is left. A section over its room shows
    its start in a quarter of it and its end in the rest, at whole lines, with the same line between them; a line longer
    than its part is cut, the line between then saying `left out or cut here`.
  - The kept text of a cut stream is also saved, and the line between the two parts names the file by its absolute
    path, last, and says that the read tools cut very long lines: `; read_file and search (they cut very long lines)
    can open the whole stdout saved in <path>`, or, over 1 MiB, `... can open the start and end of stdout, at most
    1 MiB, saved in <path>`. The file holds the whole stream, or, over 1 MiB, its start and its end with a line `[N bytes left out here]`
    between them, 1 MiB at most, so `read_file` takes it. `CommandEnv.outputFiles` is the port; the extension passes
    `TemporaryOutputFiles`: one folder per window in the system's temporary folder (0700, files 0600), made at the
    first save, the 20 newest files kept, removed on deactivation (a host that crashes leaves it to the system). A file
    is named by its stream and content, so a command that fails the same way twice still gives the same text to the
    repeated error check. A folder removed or swapped for a symlink since is never written through: a new one is made.
    When the save fails, the cause is logged and the result names no path. An output holding a NUL byte is not saved,
    since `read_file` refuses it as binary. The eval bench passes no port, so its results name no path. After a reload, the path in a saved conversation is refused.
  - `brokeCode.commandTimeoutSeconds` (integer, default 120, at least 1, `application` scope, read from `globalValue`
    at each command; capped at the longest timer delay, about 24 days). At the timeout, or on Stop, New chat, the other
    navigation, and deactivation during the run, the group gets SIGTERM (`process.kill(-pid)`), then SIGKILL two
    seconds later unless the group is gone by then (checked every 20 ms). The result waits until the group is gone or
    SIGKILL was sent, so it never claims a stop that has not happened, and then for the output pipes, at most half a
    second more, since a process that left the group may hold them. A stop during the run ends the reply `stopped`.
  - Once the shell exits, the output gets 200 ms to drain. A process still in the group then (a background job, its
    output redirected or not) is stopped the same way, and the result ends with a line saying what is true when it
    settles: "were stopped" (the group is gone), "did not stop on SIGTERM; they were sent SIGKILL after 2 seconds",
    "were sent SIGKILL as the extension shut down" (deactivation, below), or "could not be stopped; they may still be
    running" (the signals failed). A process that left the group (`setsid`, a
    daemon) is not stopped, and the result stops waiting for the pipes it holds. A Stop after the shell exited keeps
    its exit code. macOS answers EPERM for a group of zombies, so only a group a signal 0 reaches counts as alive.
  - A signal that fails with ESRCH (the group is gone) or EPERM (zombies, or processes that changed user and could not
    be stopped anyway) is ignored. Any other failure adds a line `Sending <signal> to the command's processes failed
    (<code>).` to the result, whose status still follows the exit code. When SIGKILL itself fails, the result never
    says the command stopped: a timeout's first line is `timed out after N seconds; its processes could not be stopped
    and may still be running` (the step row then shows the generic error status), a Stop's is `run_command: Stop could
    not end the command; its processes may still be running.`.
  - Deactivation also calls `killRunningCommands` synchronously from `deactivate`: SIGKILL at once to every group still
    running or in its grace, since the host may exit before a scheduled SIGKILL fires. Ownership is per run, not per
    group id (`ownCommandGroup`): a run claims its group at spawn and releases its own claim, by identity, once the
    group is gone, got SIGKILL, or the run settled, so a later run that gets the same id keeps its claim. Deactivation
    releases every claim and tells each run, which cancels its pending SIGKILL and probes: once released, a run never
    signals that id again, since the system may reuse it. A SIGKILL that fails there for another reason than ESRCH or
    EPERM is logged and reaches that run's result as a failed-signal line, so the run never says it stopped; a run not
    yet stopping ends as stopped, a timeout or a leftover cleanup keeps its reason. Accepted limit: a host that crashes never calls it, so a process that ignores SIGTERM can then
    outlive it.

## Check command

- "broke-code: Set the check command" (`broke-code.setCheckCommand`, Command Palette) opens an input box holding the
  current value. A text sets the workspace's check command, trimmed; an empty one clears it; Escape changes nothing. A
  failed save shows an error. It is kept in the workspace memento (`brokeCode.checkCommand`), never in a setting, so a
  repository cannot ship one (ADR 0002, addendum of 2026-12-23). A stored value that is no text reads as none.
- When a turn reaches its final answer and has recorded a write since the check command last ran (an applied write, a
  script's included), the controller runs it (`runCheck`) before the turn ends. So never in Plan, which writes nothing,
  nor after Stop, a failed reply, or a halt. The memento is read then, so a change made during the turn counts.
- It is `run_command`'s own run (`runCommandTool`), accepted without a click in every mode: the first workspace folder,
  the same shell, timeout, output caps, result budget, and the Full access sandbox. The reply holding the answer stays `streaming`
  meanwhile, and `ChatState.checkRunning` holds the command. Stop ends it as it ends a command: the reply ends
  `stopped`, with no step.
- Each run is a tool step after the answer it ran on: `name` `check_command`, `args` `{ command }`, the status and text of
  the run, `approval` `auto`. It takes one step of the turn's count. A turn at its step limit has already halted before
  any answer, with the `stepLimit` sentence, so the check does not run then; a check that fails on the last step halts
  the turn on `stepLimit`.
- Exit code 0 ends the turn `done`. The answer stays the turn's last reply, so Retry, Edit, "Undo changes" (which says
  commands are not undone), the queue, and `hasFinalAnswer` act on it as without a check. The result goes to the model
  with the next message, joined to it.
- Any other result (another exit code, a signal, the timeout, a shell that cannot start) goes to the model as a
  `<tool_result tool="check_command" status="error">` user message, for a native provider too since no native call asked
  for it, and the turn goes on. The result ends with one sentence (`checkRequest`): "This check runs when you finish a
  turn that changed files. Fix the cause, or explain what blocks it."
- It runs again only after a further write, and at most twice per turn (`MAX_CHECKS`). The second failure's sentence says
  it will not run again and asks what still fails; the model then ends the turn with its answer.
- A command that matches a denied command (`deniedEntry`, in every mode) does not run: its step is an `error` with no
  `approval` and says which entry matched. It ends the turn, as does a check with no workspace folder to run in, since
  the model could change nothing about either.
- A turn whose last check did not pass never looks successful: its last reply carries a line in the error color
  (`docs/spec/chat-panel.md`), and its notification is a warning.
- Accepted limits. When a failed check takes the turn's last step, the turn halts on `stepLimit` without a further
  answer about the failure. When an automatic summary runs right after a failed check, the summary does not carry the
  check's output, so the model may answer without fixing it; the chat still shows the failure.
- The model cannot call it: `check_command` is never offered, a call by that name is an unknown tool's malformed step,
  which `isCheckStep` tells apart by its status, and the system prompt does not mention it.

## Replies, history, and the agent turn

- Reasoning output (`<think>` tags, `reasoning`, or `reasoning_content`) shows collapsed in the chat. The parser
  never looks for tool calls in it, and the conversation history sent back to the model drops it. A reply with no
  reasoning yet whose content holds a bare `</think>` line (alone on its line, no `<think>` before it) reasoned as
  content: a chat template opened `<think>` in the prompt, as Qwen 3.8 on vLLM without a reasoning parser does (#58).
  Once that line streams in, the text before it moves to the reasoning and the answer starts after it (`lateReasoning`);
  until then the reasoning shows as answer text. The commit message drops it the same way. Accepted cost: an answer
  holding a bare `</think>` line loses the text before it.
- Each request of an agent turn sends a `system` message first, then the history: each user entry's composed text,
  each assistant answer verbatim with its call block (reasoning never), and each tool step as a `user` message
  `<tool_result tool="<name>" status="ok|error">`, the text, then `</tool_result>`, never the OpenAI `tool` role
  (ADR 0001); a native provider's history differs (see "Native tool calls"). A malformed call's message goes back the same way with `status="error"`, with `tool` the tag name the block
  opens with, a known tool or not, and `tool="unknown"` only when no tool name can be read, as for an empty reply. A
  reply without text is left out of the history, unless a tool step follows it: an empty reply goes back as an
  assistant message with `content: ""` before its step. The roles alternate, since Gemma's chat template requires it
  (ADR 0001, 2026-11-12): in every history sent, a turn's request and the summary request alike, a `user` message that
  would follow another `user` message (a tool result, a user message whose reply was left out, the summary's message,
  `SUMMARY_REQUEST`) joins it after a blank line, its text unchanged and in order, so a message typed after a
  `stepLimit` or `malformedCalls` halt, or after a reply that failed or stopped without text, goes in the same `user`
  message as the one before it. A request with no such pair is byte-identical to one without the rule. An undone write step (#94) goes back with one more line after its text, inside the same wrapper: `The user undid
  this change afterwards.`, so the model does not answer from a change that no longer stands. An undone step before the
  summary the history starts at is no longer sent, so its own line never reaches the model: after the summary's text
  comes, per such step in order, a blank line then one line each, `The user undid this change, which the summary above may still describe: <tool> <path>`, the path being
  the step's `path` argument as the model wrote it (maintainer decision, 2026-11-12), before any text joined after the
  summary; derived from the entries at each build, never stored, counted by the estimate, and in `/compact`'s request
  too. A step still sent gets its own line only. `toHistory`
  (`history.ts`) builds it, and leaves the oldest tool results out of a request that would fill the context (below). After a summary (`/compact`, below), the history starts at it.
- While a reply streams, a `<tool_result` the model writes after a complete call, or the opening tag of another call (a
  known tool or a wrapper, starting a line or with only whitespace since that call, or a known tool right after its wrapper) after it (`replyCut`), cancels the request, and the reply ends `done` at the
  end of that call (ADR 0001, 2026-11-10 and 2026-11-12): models forge results of calls that never ran, and Gemma on
  vLLM once repeated one call for 24 minutes. An opening with no complete call before it stops nothing. After a run of
  reads that may go on, neither does an opening that may belong to its next read: that read's own tag, its wrapper, or
  text inside its argument value still streaming. Anything else, a sixth read included, cuts at the end of the run.
  Prose alone never cuts: the next opening after it does, or the reply ends on its own.
- When a reply ends, its answer goes through the parser. Text and no call: the turn ends, unless the check
  command has to run first (above). It then ends when that check passes or never ran (a denied command, no workspace
  folder); a check that failed goes back to the model and the turn goes on, and after two runs the turn ends on the
  model's next answer, even with the check still failing. A call: the answer is cut
  at the end of the call block, so the chat and the history never hold the text after it, then the tool runs with the
  turn's context (`ToolRunner.run(call, { signal, requestApproval, requestAnswer })`, the abort signal, the approval
  request, and the question request), a tool step entry records its name, arguments, status, text, and approval, and the loop requests again.
  A malformed call or an empty reply: a step entry with the message (for an empty reply, "Your reply was empty. Call a
  tool, or write your answer to the user."), and the loop requests again. In a Plan turn, a closed block of
  `write_file`, `edit_file`, or `run_command` (`PLAN_BLOCKED_TOOLS`), which the parser reads as "not a known tool"
  since those tools are not offered, is no malformed call: the answer is cut at the block's end as after a call, and an
  `error` step named after the tool, with no arguments, says "<tool> is not available in Plan mode." Nothing is
  planned, written, or run, and no approval opens (ADR 0005). Any other unknown tag stays malformed, and so does a
  tool not offered outside Plan (`load_skill` without a listed skill). The reply stays `streaming` while its
  call runs, and the step and the next reply are appended together, so `isReplying` holds across the whole turn.
- Each read of a run is its own tool step (`runFollowingReads`): it takes a step of the limit, feeds the failure-loop
  tracker, and goes back as its own `<tool_result>`, all of them in one `user` message. The reply keeps `call` for the
  first read, its range spanning every read that has a step, and `content` cut at the end of the last of them: both
  grow with each step, so after Stop, a halt, or a crash the history holds exactly the calls whose results follow, and
  the reads not run, or stopped midway, leave no trace. From the second read on, the completed steps and the read
  running show in `ChatState.readRun`, and the steps are saved after the reply in flight; they join the entries when
  the run ends. The record stays at version 2.
- After each read of a run from the second on, the next request is estimated with its result. When it would fill the
  context (`fillsContext`), although it fitted without it, the step is an `error` instead: `read_file: the result was
  not returned because it would fill the context. Read a smaller range alone, in a reply with no other call.`, then the
  calls after it, which do not run, by name (`resultNotReturned`). When that error would fill the context too,
  the run ends at the step before: the read leaves no step, takes none of the limit, and its block leaves the reply, as
  if it had not been written. An error is sized with the repeated-error note it may get. When the steps before a read already fill the
  context, that read and the rest do not run, and the turn goes on as after a single read: a summary or a
  `contextFull` halt.
- An agent turn has a Stop button and stops after `brokeCode.maxToolSteps` tool steps (a user setting, `application`
  scope, default 50, at least 1; calls, Plan's refused calls, and malformed calls alike, and each call a `run_script`
  script makes, see Code Mode) as `halted` with reason `stepLimit`. The turn keeps one count (`StepCount`), read once
  when it starts: a reply's call takes its step before it runs, and the turn halts after the step that reaches the
  limit; three malformed calls in a row (`MAX_MALFORMED_IN_A_ROW`) halt it with reason
  `malformedCalls`, and a call that parses, or a call Plan refuses, resets that count. Consecutive `error` steps for
  the same tool repeating either the same trimmed error text or the same arguments (`FailureLoopTracker` in
  `failureLoop.ts`) append a short redirect note (`REPEATED_ERROR_NUDGE`) on the second failure (when the turn is not
  already halting on `stepLimit`) and halt the turn with reason `repeatedErrors` on the third (`MAX_REPEATED_ERRORS`).
  An `ok` step of a read tool (`READ_TOOLS`) between two failures changes nothing, so it keeps the streak when the next
  failure has the same tool and the same arguments; with other arguments that failure is a new attempt and starts a new
  streak, even with the same error text. Any other `ok` step, or a `malformed` one, resets the streak. A call the user
  rejected, or a `run_script` call whose script made a call the user rejected, is a decision and not a failure: it
  resets the streak, gets no note, and never halts the turn this way. A command the denied list refuses in Full access
  still counts as a failure. The same `ok`
  read (tool, arguments, and exact result) repeated with no other step between gets a note (`REPEATED_READ_NUDGE`) on
  the third (when the turn is not already halting on `stepLimit`) and halts the turn with reason `repeatedReads` on the
  fifth (`MAX_REPEATED_READS`). The reads of one reply that repeat each other get the note but never halt the turn, for
  errors too, since the model wrote them all before it could see the note; they still count, so a repeat in a later reply halts it
  once the limit is reached. A later re-read never counts, since the older result may have been left out of the
  request (`KEPT_RECENT_STEPS`, below), an automatic summary starts the count again, since it replaces the results, and
  neither does a repeated `ok` `run_command`, since polling is legitimate. Stop ends the turn at once, during a reply or a tool
  run: the step in flight is dropped, nothing later runs, and the record is saved as it stands. A failed reply ends
  the turn `failed`; so does an unexpected exception inside the turn (a bug), with an `internal` error giving its
  message, logged with its stack, so the composer never stays locked. A tool result is cut at 2,000 lines or at the result budget, whichever is smaller, and says so.

## Code Mode

Code Mode (ADR 0008) lets the model write one JavaScript script that chains the harness's tools in one reply; only
what the script prints or returns goes back to the model. It is an experimental user setting, off by default.

- The setting. `brokeCode.codeMode`: boolean, default `false`, `application` scope, tagged experimental, read from the
  user value only (`codeModeSetting`: only the user value `true` turns it on, so a workspace `settings.json` never
  does) at each send. Off, or any value that is not `true`: `run_script` is not offered, and the system prompt and
  every request are those before Code Mode, byte for byte, for every record without inner steps.
- The decision, once per send (`ChatPorts.codeMode`, `CodeModeSwitch`). With the setting on, the first send that would
  offer the tool probes the script runtime, lazily, once per window: `scriptProblem` runs, through the exact launch of
  every script (the profile, the processor time limit, the environment), a script that calls one stub tool and
  returns its answer, and requires that answer back within 10 seconds (`SCRIPT_PROBE_MS`); the turn's Stop aborts it.
  A pass gives the runtime to every later send. A failure keeps `run_script` off for the window, logs the cause, and
  shows one warning notification: "Code Mode is off in this window: its scripts cannot run here." and the cause; the
  turn goes on without the tool. A probe that Stop aborted is not kept. The kept outcome is dropped when the setting
  changes, or when a send reads it off, so turning it off then on probes again. The send's one decision gates both the
  tool list (the send's prompt; the usage display's prompt before the first send never lists the tool) and the
  runtime: the `run_script` call gets its script environment and inner calls only in a send that offered it, and the
  tool runner itself never lists `run_script`. `run_script` comes last among the tools.
- The tool. `run_script(code)`, its description unchanged from the eval's last iteration and no rule in the Rules
  list (`docs/eval.md`); a send that also offers `update_tasks` adds it to the tools the description says a script
  cannot call. `code` is a multi-line argument, or the call's whole content when it does not start with
  `<code>` (the bare form, ADR 0001, 2026-11-21). The malformed-call message shows the `<code>` form, which the parser
  accepts. The code is the body of an async function: `await` and `return` work at the top level. Its globals are the
  tool functions and `console.log` (and `console.error`, the same stream); no `require`, `process`, `fetch`, or timers.
- The script API. Each tool the send offers but those named at the end of this section is an async function of the
  same name taking one object of its arguments (each value converted with `String()`, an `undefined` one dropped). The
  host checks each call before anything runs: a tool the script may call, one object of text values, no unknown
  argument, every required one given; a refused call throws in the script. A call resolves with the result text when
  the result is `ok` and throws an `Error` holding it otherwise, a rejection by the user included. `read_file` resolves
  with the lines asked for exactly as stored (no header, no fence, no notice) and throws when the 2,000-line cap would
  cut them, naming the range to read in parts; its step keeps the mention block. The result budget never applies to a
  call a script makes: its result does not go to the model. Calls run one at a time, in arrival
  order, so `Promise.all` works but runs them in turn. The script ends when it returns or throws, or when its output
  passes the limit: then the call it did not wait for that is running is aborted, the calls queued behind it never
  run, a call it makes afterwards throws `run_script: the script has ended; this call was not made.`, and the step
  waits for the call in flight to settle: its approval and its command are cancelled, and a write already handed to
  the applier lands before the turn's next call runs, recorded for undo. The user did not stop that call, so its step
  is kept as any settled call's and joins the inner steps, with what it returned (`stopped before it finished.` for a
  cancelled approval or a stopped command): "Undo changes" marks a write that landed, the history names it, and
  Retry's and Edit's warning counts a command that started (`docs/spec/chat-panel.md`). Only Stop drops a step.
- The step's text: each printed line in order, then the returned value (a string as is, anything else as JSON), cut
  at 2,000 lines, or at the lines the result budget holds, with the usual notice; a first line that alone passes the
  budget shows its start, then `[truncated: line 1 is cut after C of its L characters; N more lines not shown]` (the
  last part only when lines follow). Nothing printed or returned gives an `ok` text telling the model to print what
  it needs. An uncaught error makes the step `error`, ending `run_script: the script stopped on an error: <message>`,
  the message cut to 2,000 characters and `…`. The host applies these cuts and the output limit below to the end
  frame it receives, since the child is untrusted and a script that leaves the vm can write that frame itself.
- The step limit. Every tool call of a turn is one step toward `brokeCode.maxToolSteps`, whoever makes it: the
  `run_script` call is one, taken before the script starts, and each call the script makes is one more, taken when
  the host admits the call (the checks above passed, and the arguments limit below), before it queues, so calls queued
  at once never pass the limit. A call when the turn's count has reached the limit throws `run_script: the agent turn
  has reached its limit of <limit> tool steps, where each call a script makes is one step; this call was not made.
  End the script with what it has so far.`, never runs, takes no step and leaves none, and asks nothing of the user;
  a call refused by another check takes no step either. A call admitted, then never run because the script ended
  without waiting for it, keeps its step in the count. The script may catch it and end; its step is recorded as usual,
  and the turn then halts `stepLimit` after that step, as after a direct call that reaches the limit. A script whose
  calls leave steps over lets the turn go on, the next reply's call counting after them. The count is the turn's
  (`InnerCalls.steps`, given by the controller): the script host never reads a setting. Every per-turn bound of a
  script's calls rests on it, as for direct calls: the steps the record keeps, and the files the undo record holds
  (each changed file's text before and after, up to 1 MiB each), at most one write per step.
- Limits, each with its own message: 8 MiB of
  arguments in the calls admitted and not yet answered, the one running and those queued behind it
  (`MAX_QUEUED_ARGUMENT_CHARS`, counted by the host as each call arrives, before it queues, and freed once the call is
  answered; a call whose arguments would pass it throws `run_script: the tool calls a script has waiting may hold at
  most 8388608 characters of arguments in all; this call was not made. Wait for a call before you make the next.`,
  never runs, and leaves no step). It bounds transient memory only, since the calls queued behind one waiting for an
  approval may wait as long as the user takes; what the record keeps is bounded by the trace (below). Each of the
  others ends the script: 10 seconds of the script's own running time between calls
  (`SCRIPT_RUN_MS`; the time a call takes, a wait for an approval included, never counts); 1 MiB of printed output,
  counted on the output as it comes back, its lines joined by line breaks, so output of exactly 1048576 characters
  passes; the child counts it as the script prints and the host checks it again on the end frame (past it, the result keeps
  the output's first 1048576 characters, the line that crossed the limit cut there, and the script ends on `the script
  printed more than 1048576 characters`); one protocol line over 8 MiB; 32 MiB of answers the child left unread; 512 MiB of resident
  memory (`SCRIPT_MEMORY_BYTES`), read with `/bin/ps` every 250 ms, since macOS applies no memory limit to a process,
  and failing closed when it cannot be read; 10 seconds for the child to exit once the host has ended its input after
  the script's end (a script that left the vm could keep it alive); and 60 seconds of processor time (`SCRIPT_CPU_SECONDS`), a kernel limit that holds even when the host died.
- The sandbox. The child is `/bin/sh -c 'ulimit -t 60 || exit 125; exec "$@"'`, then `/usr/bin/sandbox-exec -p
  <profile>`, then the runtime with `-e <bootstrap>`, in `/`, with an environment built from nothing. The runtime is
  the extension host's own executable (`process.execPath`, by its real path) run as Node, `ELECTRON_RUN_AS_NODE=1` its
  only variable (`hostScriptEnv`), with each `*.framework` folder of its app bundle's `Contents/Frameworks` readable.
  The profile is default deny and allows only: exec and read of the runtime's program; read of `/usr/lib`,
  `/usr/share/icu`, `/System/Library`, and the OS cryptex; the listing of `/`; read and write of `/dev/null`; the
  kernel's settings; the metadata of each folder above the runtime, those folders alone; and the readable paths. No
  file of the user's, no write, no network, no process, no service lookup. Every path goes as a `sandbox-exec -D`
  parameter, never spliced into the profile. Fail closed: without `sandbox-exec`, when it cannot apply the profile, or
  when the processor time limit cannot be set (exit 125), nothing runs and the step is an `error` naming the cause.
- Inner calls and approvals. Each call a script makes runs through the turn exactly as a direct call (`runCall`): its
  approval in the mode the setting holds then (Ask's diff, Accept, and Reject with a reason; Run or "Always run" for a command;
  Auto-edit's writes at once; Full access's denied commands and command sandbox), its `approval`, its line counts, and
  its tie to the file for "Undo changes". An approval it opens raises the usual `approvalRequested` event. A rejection
  throws in the script. `callRunning` is true while the script runs and no request is open, false while an inner call
  waits on its approval, as for a direct call.
- Plan. A Plan turn offers `run_script` with the read tools; in its script, `write_file`, `edit_file`, and
  `run_command` exist as functions that throw `<tool> is not available in Plan mode.`, with no approval and no step
  (ADR 0005, addendum of 2026-11-21). The Plan paragraph of the prompt is unchanged.
- The trace. The model never reads an inner step, so the context budget never bounds it; the step keeps a trace
  instead (`innerStepTrace`, applied once, as the turn builds the step, so the live rows, every save, the entries, and
  the step "Undo changes" marks hold the same one). The arguments that name what the call acted on, `path`, `pattern`,
  `start_line`, `end_line`, `command`, and `cwd`, which the undo lines, the stopped-script line, the folded turn's file
  counts, and the step row read, are each kept whole up to 4,096 characters (`NAME_ARGUMENT_CHARS`, four times the
  macOS path limit of 1,024 bytes, so a path a tool can open is never cut); past it one keeps its start, then the cut
  line below, within the 4,096. A step whose names fit that cap and whose other argument values (`content`, `old`,
  `new`) and result text fit 2,000 characters together (`INNER_STEP_CHARS`) is kept as it is.
  Otherwise the 2,000 characters are shared evenly among those values: a value shorter than its share keeps whole and
  leaves the rest to the others; a longer value keeps its start, then, on a line of its own, `[cut to save memory: <N> lines, <C> characters
  in all]`, the size it had whole, within its share. The tool, the status, `approval`, `lines`, `undone`, and
  `fromScript` are kept. Only the record is cut: the tool ran with the whole arguments and the script got the whole
  result, so a script still processes far more than the model's context holds. A trace thus holds at most 6 × 4,096 + 2,000 = 26,576 characters of values and fits the
  bound, so it loads back and bounds again unchanged; the record stays at version 2 with no new field (ADR 0003).
- Live state and the record. While a script runs, its reply stays the last entry, `streaming`, so `isReplying` and
  every guard hold. The steps of the calls it completed, marked `fromScript: true`, as traces, are staged by the turn, in call
  order: shown live in `ChatState.scriptSteps` (absent otherwise), and saved after the reply in flight, at each step,
  through the store's queue; the script gets the call's result only once that save has settled (or the script ended
  or Stop came), so it makes no further call meanwhile. A direct call's step is saved the same way, queued in the
  update that records it, but the next request does not wait for that save: the next call needs a whole reply first,
  while a script's next call comes within milliseconds. A failed save shows the panel's save error
  (`storageProblem` `saveFailed`, "Could not save the conversation.") and the script goes on: the call's result is
  unchanged, the step stays staged, and the next save holds it. When the script ends, its
  inner steps join the entries, then its `run_script` step and the next reply, in one update. On Stop, the reply ends
  `stopped` followed by the completed inner steps, and no `run_script` step: the open approval is dismissed, the calls
  still queued are cancelled, and the call in flight has its step dropped, as a direct call's is; a write it made that
  lands after Stop is still recorded for undo by the applier, tied to no step. A call that settles after Stop, New
  chat, or another navigation changes nothing: no entry, no staged step, no `callRunning`. A reload while a script ran
  shows the reply stopped, with the inner steps saved so far (`docs/spec/conversations.md`). Accepted window, the same
  as for a direct call: a crash between a write reaching the disk and its step's save landing loses that step's
  record, which for a script is at most its last completed call; without a storage folder, nothing is saved.
- History. A reply's tool group (`toolGroup`: the inner steps, then the first tool step after them a script did not
  make) goes to the model as one step. A finished script sends its `run_script` result; after its text, inside the
  wrapper, one line per inner write since undone, in order: `The user undid this change afterwards: <tool> <path>`,
  the path as the script gave it. A script with no step of its own (Stop, a reload) sends one result the history
  writes: `<tool_result tool="run_script" status="error">`, `run_script: the script was stopped before it finished,
  after these tool calls:`, one line per completed call (`<tool> <first line of its path or command>: ok` or
  `error`, never its result text), then the same undo lines; a script stopped before any call completed sends
  `run_script: the script was stopped before it finished, before any of its tool calls completed.` Inner steps are never sent otherwise. The context budget,
  the kept recent steps, the summary request, and the size estimate see a group as one step; a group with an undone
  inner write is never replaced by the left-out line. After a summary, an undone inner write before it gets the
  summary's undo line, named the same way (`<tool> <path>`). Records holding inner steps are replayed this way
  whatever the setting.
- Undo. An inner write is recorded and undone as a direct write: "Undo changes" restores its file and marks its step
  `undone`, never the `run_script` step. The Retry and Edit warning, "Changed files", and the hint about commands count
  inner steps as steps of the turn. Undo's lifetime is the same as for direct calls: memory only, lost at a reload,
  which restores the step rows and their saved `undone` marks.
- Not callable from a script: `run_script` (a script never starts another), `load_skill`, `ask_user`, and
  `update_tasks`.

## Task list

The task list (ADR 0010) lets the model keep the steps of a long task in front of it. It is an experimental user
setting, off by default, and lives in `taskList.ts`.

- The setting. `brokeCode.taskList`: boolean, default `false`, `application` scope, tagged experimental, read from the
  user value only (`taskListSetting`), once per send (`ChatPorts.taskList`). Off, or any value that is not `true`:
  `update_tasks` is not offered, no list is sent or shown, and every request is byte for byte the one without the
  feature. A change of the setting refreshes the panel at once (`taskListChanged`); a turn in flight keeps what its send
  read, and the panel's list and usage with it until the turn ends. Between turns, and before the first send, the usage
  display counts the tool, its rule, and the list only while the setting is on.
- The tool. `update_tasks(tasks)`, offered in every mode, after the other tools and before `run_script`. `tasks` is the
  whole list, one task per line: `[ ] text` (to do), `[>] text` (in progress), `[x] text` (done); blank lines are dropped.
  It replaces the list, asks nothing, and changes no file. The result is `Task list updated: <done> of <total> done.` An
  `error` says how to fix the call and leaves the list as it was: an empty list, a line without a marker and a text,
  more than 20 tasks, a task over 200 characters, more than one `[>]`. A call is a tool step like any other.
- The current list (`currentTaskList`): that of the latest `ok` `update_tasks` step of the whole conversation, whatever a
  summary replaced, so it survives `/compact`, automatic compaction, and a reload. Derived from the entries, never
  stored. A finished list, every task done, is current only until the turn that finished it ends.
- Each request of an agent turn ends with the current list: `Your task list, to keep up to date with update_tasks:`, then
  its lines, after a blank line at the end of the last user message. A native request that ends with a `tool` message
  has it at the end of that message, so no message is added. It is never stored and never in an earlier message, so the
  provider's prompt cache keeps its prefix. It counts in the size estimate, the left-out results, and the context check.
  The summary request does not hold it.

## Notifications

- When a turn ends or waits for a decision while the chat is not in view, a VS Code notification says so (#101). The
  chat is in view when the chat view is visible and the VS Code window has the focus, both read once, at the event. A
  view never opened in this window is not visible. The focus in an editor of the same window, the view still visible,
  keeps the chat in view. Nothing is notified later for an event that happened while the chat was in view, and no
  notification is withdrawn or repeated when the view shows again or the window regains the focus: VS Code cannot
  withdraw a notification, so one may outlive its event.
- The controller reports the events through an optional port, `ChatPorts.turnEvents` (`TurnEvent` in
  `notifications.ts`); the eval bench passes none. The core decides the events; the host decides whether to notify
  (`notifyTurnEvent`, over the view's visibility, the window's focus, and the setting). A port that throws is logged
  and changes nothing in the turn.
  - `approvalRequested`: one per approval request that opens, a write in Ask or a command, with the request's kind and
    summary, reported once `ChatState.approval` holds it. A write accepted at once (Auto-edit, Full access), a
    command Full access runs or denies, and an always-run command open no request and report nothing.
  - `turnEnded`: one per turn that ends `done`, `failed`, or `halted`, reported once the published state holds the
    final status, with the status, the halt reason or the failure, whether the reply that ended it is a summary entry
    (a `/compact`, or an automatic summary that failed and so ended its turn), and whether that reply's text is empty
    once trimmed. A `/compact` is a turn of its own. An automatic summary reports nothing of its own: its turn reports
    once, when it ends. Each turn of a queue reports its own end, and a queued message starting reports nothing.
  - A turn that ends `stopped` reports nothing, whatever stopped it: Stop, New chat, opening or deleting a
    conversation, a provider removed or changed in the settings, deactivation.
- One notification per event, each with one button, "Show chat":

  | Event | Severity | Text |
  |---|---|---|
  | Write approval | information | `broke-code is waiting for your decision: {0}`, the request's summary (the path), never cut |
  | Command approval | information | the same text with the command cut (below) |
  | Turn `done` | information | `broke-code finished its turn.` |
  | Turn `done`, its last check command not passed (`checkFailed`) | warning | `broke-code finished its turn, but the check command did not pass.` |
  | `/compact` `done` with a summary text | information | `broke-code summarized the conversation.` |
  | `/compact` `done` with no text | warning | the chat's sentence, `The model's reply held no summary.` |
  | `failed`, a summary or not | warning | `broke-code failed: {0}`, the chat's message for that failure (`describeProviderError`), without its technical detail |
  | `halted` | warning | the chat's sentence for that halt reason (`describeHalt`, the summary variant for a `/compact` halted on a full context) |

- A command is cut to its first line: leading whitespace and line breaks are dropped, then the first line is kept as
  it is. When that line is longer than 80 UTF-16 units, or more lines follow, blank or not, it is cut to at most 79
  units, never inside a surrogate pair, and `…` is added. The line break that ends the command starts no line: `ls\n`
  gives `ls`, and `ls\n\n` gives `ls…`.
- "Show chat" focuses the chat view with the view's focus command, as the editor entry points do, whatever conversation
  it shows by then, and does nothing else: the decision stays in the chat, and an approval answered or cancelled
  meanwhile is no longer there. A view that cannot be focused shows the error "Could not open the chat". A notification
  that cannot show is logged.
- `brokeCode.notifications` (boolean, default true, `application` scope, read from `globalValue` at each event):
  notifications are off only when the user value is `false`. A value set only in a workspace, or one that is not a
  boolean, leaves them on.
- The halt sentences and the empty summary's sentence live in the core (`turnEndText.ts`), each taking a translator as
  `describeProviderError` does, so the panel and the host share one wording and one set of English keys.
- Not notified: the commit message command, which shows its own progress. No sound, no notification outside VS Code,
  no unread badge.

## Context budget and summaries

- The result budget (`resultBudget` in `limits.ts`): one tool result holds at most a fifth of the model's context, in
  characters at the model's ratio (below): `floor(size * t / 50)`, `t` the ratio times 10. That is 26,214 characters
  for 32,768 tokens at the starting ratio of 4, so the last 3 results, which are never left out, and the prompt fit
  together. The controller computes it once per call, after the reply that made the call, so a ratio that reply taught
  counts, and passes it as `ToolContext.resultBudget`; the 2,000-line and byte caps still apply, the smaller wins. It
  counts the whole text of the result, header, fence, and notice included (`fitResult`).
  `read_file` shows part of its first line only when that line, whole and alone, passes the budget. In a `search` that
  found matches or timed out, ripgrep's messages about the paths it could not search take at most a quarter of the
  budget, then end with `…`, so the matches keep their room. The budget bounds `read_file`, `list_files`, `search`, `run_command`, and what a `run_script` script prints. `load_skill`, `ask_user`, the tools'
  own error messages, and mentions are not cut by it, and a call a script makes gets none. A context too small for any
  content gives the notice alone. The note a repeated error adds (`REPEATED_ERROR_NUDGE`) comes on top. A ratio that
  falls after a result was cut does not cut it again.
- Before each request of an agent turn, the first included, the controller estimates its size as the characters of the
  system prompt and of each history message's content (as `toHistory` builds it, joins included, reasoning excluded) divided by
  the model's characters per token (its ratio, next item), rounded up. Above `floor(size * 7 / 8)` of the model's context size (`fillsContext`, never a copy of its arithmetic),
  the history sent replaces the text of tool steps, oldest first over the whole conversation as sent (earlier turns
  included), with one line inside the same `<tool_result>` wrapper, same `tool` and `status`, leaving any text joined
  to that message whole:
  `[result left out to save context: N lines]` (`1 line` for one), N being the result's line count
  (`resultLineCount`: a trailing line break dropped, then split; 0 for an empty text). It replaces the fewest steps
  that make the estimate fit, rounded up to the next multiple of 4 (`LEFT_OUT_BLOCK`) and capped at the steps that
  may be replaced: the count changes about once every 4 new steps, so the requests in between only add to the prompt
  of the one before and a provider's prompt cache holds. Never replaced: the system prompt, user messages (a `/<name>` skill message included),
  assistant answers, the last 3 tool steps sent (`KEPT_RECENT_STEPS`), whatever turn they belong to, every step of the
  latest reply that has any (a run of reads holds up to 5),
  every `load_skill` step, whatever its status (a second load answers "already loaded" without the body), every
  `ask_user` step, whatever its status (the user's decision must stay in front of the model), every undone
  step (a left-out line would tell the model the change stands; the estimate and the usage display count its added
  line), and a step whose replacement line is not shorter than its text; a malformed-call step follows the same rule as the others. The
  choice is a pure function of the entries, the system prompt, the context size, and the ratio, linear in the entries, since the
  usage display runs it at each streamed delta. Only what is sent changes: the record and the chat keep every result
  whole, and the loaded skills are still derived from the entries. When the estimate is still over with every eligible
  result replaced, the history goes whole, no request is sent, and the reply that would have carried it ends `halted`
  with reason `contextFull`, saved like the other halts; it is never a `ProviderError`, which means a request was sent.
  The usage display (`ChatState.context`) counts the request as it would be sent, the completed reads of a run in
  flight included, and its optional `full` says that
  estimate still fills the context (`fillsContext`): `halts` when the next turn would end `contextFull` before sending,
  `compacts` when `brokeCode.autoCompact` is on, read from the limits as they are now, and `summaryHalts`, whatever the
  setting, when the summary request (`summaryMessages`, with the instruction files the last send or `/compact` read)
  fills the context too, so the automatic summary and `/compact` would both halt before sending. With `halts`, the panel shows one
  warning line over the message box ("The conversation fills the model's context.") with "Summarize (/compact)" under it
  (posts `compact`; New chat stays in the header), and Send, Enter, and Send now send no ordinary message; Retry,
  Continue, Edit, and "Implement in ... mode" are disabled too, since each starts a turn that would halt at once. The
  built-in commands still run, and the host checks nothing more, so a lagging panel only costs the halt it would have
  had. With `summaryHalts`, the warning line says "The conversation fills the model's context, even for a summary.
  Start a new chat with New chat." with no button, and the message box and those buttons are disabled as with
  `halts`. With `compacts`, one notice line says the next message summarizes the conversation first. From three quarters
  of the size on, or with `full`, the usage takes the full foreground in weight 600, and below `full` one notice line
  says "The context is nearly full: /compact summarizes the conversation to free it." None of these lines is a live
  region: they change with the usage, and a halt is announced as its reply ends. A `contextFull` halt ends its reply as
  the other halts do, an ordinary mark: it is a past ending, and the warning over the message box says while the context
  is still full, so the warning shows once. Its optional `leftOut` counts the results left out; while it is set, the
  line over the message box says "N older tool results are left out of the request to save context.", before the
  nearly-full sentence when both apply, so the context speaks in one place; derived from the state, never saved or
  sent. Its
  optional `reported` holds the counts the last chat request of the conversation shown reported (a turn's request or
  a summary request; the commit message's never reaches the chat's state, see `docs/spec/provider.md`), which the
  header's tooltip shows. While a request is in flight it keeps the counts of the request before it; when the request
  ends, its counts replace them, or it is cleared when the request ended without reported usage (stopped, cut,
  failed, or a reply that reported none). It is cleared too when the conversation shown changes (New chat, an open, a
  delete of the conversation shown) and whenever the selected model is set or reset, even to the same model (a model
  picked, a provider changed, a model list loaded again). Never saved: after a window reload there is none until the
  next reply. The estimate does not read it. Known cost,
  accepted: when fewer steps may be replaced than the rounded count, every one of them is replaced and the count
  grows with the next step, which changes the prompt's prefix and defeats a provider's prompt cache for that request.
  A context that keeps 3 or more replaceable results whole beside the last 3 steps never gets there; with 2, 1, or 0,
  about 2, 3, or 4 requests in every 4 do, and a long turn drifts there as it nears a full context. Nothing is
  remembered between requests but the model's ratio: an undo, a new context size, a mode change, a loaded skill, a new
  summary, or a lower ratio recomputes the count and may change the prefix once. A turn reads the step limit, the context sizes, `brokeCode.autoCompact`, and Plan once, when it starts; a
  settings change reaches the usage display at once (`limitsChanged`) and the turns from the next send. The ratio is
  not read once: each request of a turn, and each estimate of the usage display, reads the model's ratio as it is then. A mode change
  cannot land during a turn (the selector is disabled and `setMode` ignored while a reply is in flight), and the
  usage display follows it at the next send, which composes the prompt of the new mode. The display counts the
  system prompt the last send composed, in any conversation shown, since instruction files and skills are the
  workspace's; before the first send of the session, the one without instruction files or skills. Only the task list's part
  follows its setting between turns (Task list, above). It updates once a send has composed it, before the
  request goes.
  Leaving results out is a deterministic cut, with no model call; a summary is asked for with `/compact` (below), or,
  with `brokeCode.autoCompact` on, by the turn itself (below).
- The ratio (#137, ADR 0006): for each model of each provider (the provider's name and base URL and the model's name
  together), `ProviderSupport` keeps one number of characters per token, in memory for the life of the extension host,
  beside the usage field's state (`docs/spec/provider.md`). It starts at 4 (`DEFAULT_RATIO`) and only goes down. A
  sample comes from a chat completion request whose reply completed (`done`) and reported `prompt_tokens` of at least
  1,000 (`MIN_SAMPLE_TOKENS`): the request's characters (`charactersOf`: the UTF-16 lengths of the contents of every
  message sent, what the estimate counts) divided by `prompt_tokens`, rounded down to one decimal. The ratio becomes
  the smaller of itself and the sample, never under 2 (`MIN_RATIO`). `streamChat` takes the sample, so a turn's
  requests, the summary requests of `/compact` and of automatic compaction, and the commit message's request all teach
  it; a stopped, cut, or failed reply teaches nothing. Since it never goes up, a server that truncates an oversized
  request without an error (it reports too few tokens, a high sample) changes nothing. The estimate of a text is
  `ceil(characters * 10 / t)` and the most characters that fit a room of tokens are `floor(room * t / 10)`
  (`largestFittingCharacters`), with `t` the ratio times 10, an integer from 20 to 40, so they are exact; the size
  functions take the ratio as an input. A lower ratio takes effect at the next computation, inside a running turn too,
  so the usage display and the request use the same ratio at the same moment. When a reply lowers the ratio of the
  selected model, the controller publishes its state at once, with the same entries, so the header's estimate moves
  before the reply settles. A lower ratio never puts back a result that was left out; when the request does not fit
  even with every eligible result left out, the history goes whole and the turn ends on a full context or a summary,
  as above. Selecting another model uses that model's ratio, or 4; a provider whose base URL was edited is another
  provider and starts at 4. Nothing is saved: the record and the protocol are unchanged, the webview computes no
  estimate, and after a window reload every ratio is 4 again.
- `/compact` (#90) asks the model for a summary of the conversation shown. `ChatController.compact` sends one request,
  registered as a reply like `send`'s, so Stop, saving, navigation, and "a reply is in flight" (Send queues, the
  pickers and the mode selector are disabled) treat it as any reply. It returns `ignored` when Send would not act,
  and `nothingToSummarize`, which the host shows as an information notification ("Nothing to summarize: the
  conversation is empty or was just summarized."), when the conversation has no entries or its last entry is already
  the summary the history starts at; nothing is sent then. The request: a system prompt of its own
  (`composeSummaryPrompt`: a role sentence saying the model summarizes a conversation between a user and a coding
  agent, then the instruction files read now; no call format, rules, tools, or skills), then `summaryHistory`: the
  history as sent (from the last summary), with every tool result the leave-out rule may replace replaced, the last 3
  included (maintainer decision, 2026-11-12; cost: the summary sees the calls and answers, not the files read), then
  `SUMMARY_REQUEST`, a user message asking for the goal, the decisions, the files read or changed with their paths, and
  what remains to do, joined after a blank line to the history's last message when that one is a user message (a
  tool result, or a user message whose reply was left out), by the history's one join rule. When its estimate, at the
  model's ratio, still fills the context (`fillsContext`), no request is sent and the entry ends `halted` with `contextFull`, its wording "Not
  summarized: …". Known cost: a prefix of its own defeats a provider's prompt cache for that request. The reply is an
  assistant entry with `summary: true`, streamed under a separator ("Summarizing the conversation…", then
  "Conversation summarized", or "Conversation not summarized" when it ended otherwise than `done` with text); it is
  never parsed for a call (a call-shaped block runs nothing), and reasoning is handled as for any reply. As after a
  send, a summary that ends `done` sends the first queued message.
- From then on the history sent starts at the last summary entry that ended `done` with text (`historyStart`): the
  system prompt, one user message `Summary of the conversation so far:`, a blank line, and the summary (then the lines of
  the undone steps it replaces, see the history above), then the entries after it; when the next entry sent is a user message, its composed text joins the summary's message after a
  blank line, by the history's one join rule. A summary that failed, was stopped, halted, or came
  back empty (only whitespace) changes nothing and is never sent; its error shows as for any reply, and a `done` empty
  one says "The model's reply held no summary.". The leave-out rule, its last 3 steps, and the usage display count
  only what is sent, so after a summary the header's usage drops. Entries before it stay in the record and the chat,
  as one group under the line "Earlier messages are no longer sent to the model: the summary below replaces
  them.", derived from the entries, never stored. The group is not dimmed, so it stays readable; the line says it. The record keeps version 2: `summary` is an optional field of the
  assistant entry (ADR 0003's rule); an older build shows the summary as an ordinary answer and resends the whole
  history, which is harmless. The `contextFull` halt of an agent turn names `/compact` beside New chat.
- Automatic compaction (#91): `brokeCode.autoCompact` (boolean, default false, `application` scope, read from
  `globalValue` like the providers through `userLimits`, once when a turn starts; `TurnLimits.autoCompact`, false when
  the source passes none, as the eval bench does, so the bench never compacts). Off, or set only in a workspace
  `settings.json`, nothing changes. On: before a request of an agent turn, when the estimate still fills the context
  after the leave-out rule, the controller builds `/compact`'s summary request (`summaryMessages`: the summary system
  prompt with the send's instruction files, then `summaryHistory`); when that request fills the context too, at the
  same ratio, nothing is
  sent and the waiting reply ends `halted` (`contextFull`), with no summary entry. Otherwise the summary entry
  (`summary: true`) takes the waiting reply's place and streams in the same turn: the turn stays in flight (Stop
  shows, `isReplying` holds, Send queues as during any reply), it is no tool step and counts nothing toward the step limit. Ended `done` with text, it
  is followed at once, in the same update, by a new waiting reply, and the loop builds the request again. At most one
  automatic summary per request: still over the threshold, the reply ends `halted` (`contextFull`), as before. A
  summary that fails ends the turn `failed` with the provider's error on the summary entry; stopped, the turn ends
  `stopped` with the summary as its last entry, and the history is unchanged; `done` but empty, the reply after it
  ends `halted` (`contextFull`). The history sent from an automatic summary: the system prompt, then one user message,
  `Summary of the conversation so far:`, a blank line, the summary (and the undone steps' lines), a blank line, and the turn's user message as
  composed when it was sent (mentions and a `/<name>` skill text included), word for word, so the model keeps the
  request it is working on (scouting decision, 2026-11-12); then the entries after the summary. A later request of the
  same turn may compact again, quoting the same message. No record field tells an automatic summary from a manual
  one: it is derived (`isAutomaticSummary`): the turn's next reply follows an automatic summary, while after
  `/compact` only a user message or another summary can, since a reply only ever follows a user message or a tool
  step; the quoted message is the nearest user message before it, since `/compact` never runs inside a turn. A failed
  or stopped automatic summary has nothing after it and reads as a manual one, which changes nothing, since neither is
  sent. Its separator says "Conversation summarized automatically" once sent ("Summarizing the conversation…" and
  "Conversation not summarized" as for `/compact`). The turn's message the request quotes sits in the group before
  the summary and shows with the dim line "Still sent with the summary" (maintainer
  decision, 2026-11-12), derived from the entries (`sentEntries`), never stored.

## System prompt

- The call format shows one example call (`exampleCall`), said to show only the shape: a real call of an offered tool,
  `read_file` with the path `path/to/example.txt`, or the first offered tool with its required arguments when
  `read_file` is not offered. It parses, so a model that copies it usually reads a missing file and gets an error it can
  recover from. The messages for an unknown tool and for a forged result show the same example. None of them teaches
  placeholder tags (ADR 0001, 2026-12-23): an unknown tool's message only names the tag the model wrote, and a saved
  conversation keeps the messages it recorded. A native request's prompt and messages have no example.
- After the tools, the system prompt has a "Skills" section, one `- <name>: <description>` line per skill listed to
  the model, telling it to call `load_skill` first; without such a skill the section is absent, and so are the
  `load_skill` tool and its rule (reading a loaded skill's files by the absolute path the result gives, read-only
  outside the workspace): the
  controller offers the runner's tools less `load_skill` (`offeredTools`), so its call is then malformed.
- When `ask_user` is offered, its rule follows the general rules: when the request names one thing and several
  distinct ones match it, such as two functions defined with the same name in two files, call `ask_user` to ask which
  before any write instead of changing them all or picking one; otherwise do not ask. Its wording was chosen on the
  eval's `ask` scenario (`docs/eval.md`). Without the tool, the rule is absent and the prompt is the one before #142.
- When `update_tasks` is offered (Task list, above), its rule follows too: for a task of three or more steps, write the
  whole list before the first step, then update it as each step ends; skip it for a simple request. Its wording is not
  measured: no eval was run with it (`docs/eval.md`).
- In a Plan turn, `offeredTools` also leaves out `write_file`, `edit_file`, and `run_command`, so their rules drop with
  them, and `composeSystemPrompt(tools, instructions, skills, mode)` replaces the role sentence with one saying the
  agent reads files, followed by a "Plan mode" paragraph: read what it needs, answer with a plan of the changes, file
  by file, in order, change no file and run no command. `ask_user` and its rule stay, since a question changes
  nothing (ADR 0005, addendum of 2026-11-13); the Plan role sentence is left as it is, although it speaks of reading
  only, since no eval measures a Plan prompt. Without a mode, or in Ask, Auto-edit, or Full access, the prompt is
  byte-identical to the one before Plan; the eval bench passes no mode. A `/<name>` message loads its skill in Plan
  as in any mode; a skill that asks to write meets the refused-call step.
- The system prompt includes `~/.agents/AGENTS.md`, then each workspace folder's `AGENTS.md` (labelled with its
  folder name in a multi-root workspace), read at each send under the mention caps (1 MiB, 2,000 lines). A missing
  file is left out; an unreadable one is logged and left out. The home file follows symlinks; a workspace file is
  held to the workspace boundary. `CLAUDE.md` is not read.
