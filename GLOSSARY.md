# broke-code

A VS Code chat extension that runs a coding agent against LLM services without native tool calling. The model
writes its tool calls in the text of its reply, and the extension reads and runs them. A provider may opt in to
native tool calls instead.

## Agent loop

**Native tool call**:
A tool call carried by the API's dedicated tool fields (`tools` in the request, `tool_calls` in the reply), outside
the reply text. broke-code uses it only with a provider whose entry sets `"toolCalls": "native"` (ADR 0009); the
loop after the call is read is the same as for a body tool call.
_Avoid_: function calling, tool mode, agentic mode

**Body tool call**:
A tool call the model writes inside the text of its reply, in the format the harness prescribes.
_Avoid_: simulated tool call, text tool call, fake agentic mode

**Run of reads**:
Up to five body tool calls to `read_file`, `list_files`, or `search` written one after the other in one reply, with
nothing but whitespace between them. They run in order, each its own tool step; any other call runs alone in its reply.
_Avoid_: batch, parallel calls, grouped calls

**Harness**:
The loop that sends the prompt, reads the tool call from the reply (a body tool call, or a native tool call for a
native provider), runs the tools, and feeds the results back to the model.
_Avoid_: agent mode, simulated agentic mode, runner

**Agent turn**:
One user request and every tool call and tool result it triggers, up to the model's final answer: a reply with text
and no call. An empty reply is no final answer.
_Avoid_: run, task, iteration

**Retry**:
Running the last agent turn again in place of its first attempt: every entry after the last user message is removed
for good, and that message goes to the model again as it did then, its mentions and skill text not read again. Files
written and commands run by the removed steps stay as they are, so the chat asks first when there are any. Offered
under the last reply while no `/compact` summary follows the last user message.
_Avoid_: regenerate, redo, rerun

**Final answer**:
The last entry of a conversation, or the one before it when the **check command** ran on it, when that entry is a
reply that is not a summary, ended `done`, and holds text. While Plan is
on, it carries the "Implement in ... mode" button (see **Mode**).
_Avoid_: last reply, plan entry

**Continue**:
A new user message, shown as "Continue", that asks the model to carry on from where its last agent turn stopped:
offered after **Stop**, the step limit, three malformed calls, or a repeated failing call or read, never after a
context-full stop. It removes nothing.
_Avoid_: resume, keep going

**Edit**:
On the last user message, wherever **Retry** is offered: puts the message's text back in the message box and marks its
agent turn as about to be replaced. Sending then removes that message and its replies for good and sends the new text
as an ordinary message; Cancel, or any change of the conversation, leaves them. Like Retry, it reverts no file and no
command. Not the Edit of a queued message, which takes that message out of the queue.
_Avoid_: rewrite, amend, edit and resend

**Tool step**:
One body tool call inside an agent turn and the result sent back to the model; a malformed call, or an empty reply, and
the message saying what is wrong count as a step too. The chat shows each step as a compact row. When a request would
fill the model's context, the oldest steps' results go to the model as one line saying they were left out; the chat and
the saved conversation keep them whole. Once an agent turn has ended, the steps and replies before its last reply fold
under one row that says what the steps did ("Read 3 files, changed 1 file, ran 1 command") when they hold at least two
steps; the last reply, and a step after it, stay in view. Each step there has one kind (read, listed, searched, loaded,
edited, ran, or other); paths count once after a lexical cleanup (`a.ts` and `./a.ts` are one file). The row wraps in a narrow panel.
_Avoid_: tool use, action, iteration

**Check command**:
A shell command the user sets for the workspace, such as `bun test`, which an agent turn that wrote a file runs on its
own once it reaches its final answer, without a click and in the **sandbox**. Each run is a **tool step** named
`check_command`, though no call asked for it and the model cannot call it. A failure goes back to the model and the
turn goes on; it runs at most twice per turn, and the chat says so when the turn ends with it still failing. Kept in the
workspace's storage, never in a setting, so a repository cannot ship one. Off until set.
_Avoid_: hook, verify command, test command, post-turn command

**Code Mode**:
The experimental user setting `brokeCode.codeMode`, off by default: a send offers the `run_script` tool, so the model
may write a **script** in place of separate calls. On only from the user value, and only once a probe has run a
script in this window. Combines with every mode.
_Avoid_: script mode, programmatic tool calling

**Script**:
The JavaScript a `run_script` call holds: the body of an async function whose globals are the harness's tools, as
async functions, and `console.log`. It runs in a separate process under a default-deny macOS sandbox, so it acts only
through its **inner calls**; only what it prints or returns goes back to the model. The `run_script` call is one tool
step, and each of its inner calls one more, toward the turn's step limit.
_Avoid_: code block, snippet, program

**Inner call**:
A tool call a **script** makes. It is approved, run, and recorded as a direct call is: its own tool step, marked
`fromScript`, counted toward the turn's step limit, shown one level in under the script's row, and never sent to the
model, which reads the script's output. A call past the step limit is refused inside the script and never runs.
Its step keeps a trace: the path, pattern, or command it acted on whole up to 4,096 characters, and long file text
and result text cut to a bounded start, ending with their whole size.
_Avoid_: sub-call, nested call, child call

**Task list**:
The steps of a long task as the model keeps them with the `update_tasks` tool, each to do, in progress, or done. Offered
only with the experimental user setting `brokeCode.taskList`, off by default. The panel shows the current list above the
message box, and each request of an agent turn ends with it until the turn that finishes it ends. Read from the
conversation's tool steps, never stored apart.
_Avoid_: plan (that is the answer in Plan **mode**), todo list, checklist

**Approval**:
The user's Accept (Run, for a command) or Reject of a tool call that changes the workspace or runs a command, given in
the chat while the agent turn waits; a rejection, with its optional reason, goes back to the model as the call's
result. A write shows its line counts and Show change, which brings its diff back. The Command Palette offers the same
decisions; in the panel, ⌘Enter accepts or runs and ⌘Backspace rejects. The mode can approve writes without asking, and, in Full access, commands too, run in the sandbox. "Always run"
approves one command now and from then on (**always-run command**).
_Avoid_: confirmation, permission, consent

**Always-run command**:
A command the user chose "Always run" for: its exact text and the folder it runs in, remembered for the workspace. In
Ask and Auto-edit it runs without asking, in the **sandbox**, the clicked run included; any other text or folder asks,
and so does one a **denied command** matches. "Manage always-run commands" in the Command Palette removes it.
_Avoid_: allowlist, trusted command, whitelisted command

**Error report**:
The errors VS Code reports for a file after `write_file` or `edit_file` changed it, added to the call's result: those
new since the change, one line each, and how many were already there. When the errors from before the change are not
known, it lists the file's errors without calling any new. TypeScript and JavaScript files are checked on demand; for
the others it depends on the language's extension, and some, such as JSON's, report only for files open in a tab. Left
out when it has no error to list or VS Code reports nothing in time, so its absence never means that the file is clean.
A script's writes get none.
_Avoid_: diagnostics check, lint feedback, problems (that is `@problems`)

**Question**:
One question the model asks the user inside an agent turn with the `ask_user` tool, when only the user can settle a
choice. The chat shows it where an **approval** shows, with the options the model proposes and a field for another
answer, and the turn waits; the answer goes back to the model as the call's result. Stop and leaving the conversation
cancel it. Not a **queued message**: a message sent from the message box meanwhile waits for the turn to end.
_Avoid_: prompt, clarification, the user's question (that is a message)

**Undo changes**:
The chat's way back from the writes of an agent turn: under the last reply of the latest turn of the conversation
shown that wrote a file, it puts each file that turn wrote back to its text from before the turn, or deletes a file the
turn created, file by file. A file changed since, or unsaved in an editor, is skipped untouched and retried at the next
click. The text from before the turn is held in memory only, until a later turn writes a file, Retry or Edit removes that turn,
the conversation shown changes, or the window reloads. Commands are never undone. Each write step of a file put back is then **undone**: its
row says so, the saved conversation keeps the mark, and the model reads that the user undid the change, also once a
summary replaces that step.
_Avoid_: revert, rollback, checkpoint, restore point

**Changed files**:
The list over "Undo changes" of the files the held turn created or edited and still holds, each with its added and
removed line counts since before the turn; a row opens the file's diff, its text before the turn against the file as
it is now. It shows exactly when "Undo changes" does and lists no change a command made.
_Avoid_: modified files, diff list, file changes

**Mode**:
What an agent turn may do, shown and picked in the message box: **Ask** waits for the user's approval of each write;
**Auto-edit** approves writes without asking; **Full access** also runs commands without asking, in the **sandbox**,
and refuses a **denied command**; **Plan** offers the tools that change nothing (the read tools and `ask_user`, the **question**), so the model answers
with a plan and nothing is written or run. Ask, Auto-edit, and Full access are the user setting `brokeCode.mode`, so they apply to every
window; Plan is kept per workspace and wins over the setting while on. A turn reads Plan when it starts. Commands wait
for Run in Ask and Auto-edit, but for an **always-run command**. Under a plan's **final answer**, "Implement in <mode> mode" leaves Plan for the mode the setting holds, without writing the setting, and sends "Implement the plan
above."
_Avoid_: agent mode, approval mode, permission mode

**Sandbox**:
The macOS `sandbox-exec` profile a command runs in when it runs without a click, in Full access, as an **always-run
command**, or as the **check command** in any mode, and at the click on "Always run": every write outside the
workspace folders, the temporary folders, and the cache folders fails with "Operation not permitted"; reads and the
network stay open. A command the user clicked Run on never runs in it.
_Avoid_: jail, container

**Denied command**:
An entry Full access refuses a command for, and any mode the **check command**, without running it: a built-in one (`sudo`, `git push --force`, ...) or one
of the user setting `brokeCode.deniedCommands`. It catches a known risky command early and is never the guard, since a
command can be spelled to slip past it; the sandbox is. In Ask and Auto-edit, a command it matches waits for Run and
can never be an **always-run command**.
_Avoid_: blocklist, blacklist, forbidden command

**Command output folder**:
The window's private temporary folder that holds what a command wrote when its result shows only the start and the end.
The read tools may read it, the write tools may not, and it is removed when the window closes.
_Avoid_: log folder, output cache

**Result budget**:
The most characters one tool result may hold: a fifth of the model's context at the model's characters per token. The
2,000-line and byte caps still apply. A mention, a loaded skill, and the result of an **inner call** have none.
_Avoid_: result cap, output limit

**Queued message**:
A message the user sends while a reply is in flight (an agent turn or a summary). It waits, under the message box,
and is sent as if typed then when a turn ends with a final answer or a summary succeeds, its mentions read and its
skill loaded at that moment; one turn each, in order, at most 10. A turn that ends any other way pauses the queue
until "Send now" or a turn that ends with a final answer. Edit puts it back in the message box; New chat and leaving
the conversation shown put every queued message back there. Never saved, and lost at a window reload.
_Avoid_: pending message, steering, follow-up

**Conversation**:
One thread of messages in the chat panel, saved per workspace and listed in its history; a new chat starts a new
one.
_Avoid_: session, thread, task, history item

**Excerpt**:
The line of a conversation's text that History shows under a row found by its messages rather than its title: the
text around the first match, at most 120 characters, with "…" at each cut end, as plain text.
_Avoid_: snippet, preview, extract

**Reasoning**:
The text a model writes before its answer to work the problem out, shown collapsed in the chat, never sent back
to the model, and never read for body tool calls.
_Avoid_: thoughts, chain of thought, thinking

**Reasoning effort**:
How much reasoning the user asks the selected model for (Low, Medium, or High), sent as `reasoning_effort`, or
Default, which sends nothing and leaves it to the provider. Picked in the panel header, remembered per model.
_Avoid_: thinking budget, effort level

**Code block**:
A block of code in an assistant answer's Markdown, fenced or indented. Once its text is final it has Copy and Insert
at cursor, which take its code without the fence lines and its final line break. The call block, a tool step's result,
reasoning, and a user's message are not code blocks.
_Avoid_: snippet, code fence (for the whole block)

## Connection

**Provider**:
An LLM service broke-code talks to, identified by a base URL and an optional API key, that serves one or more
models through the OpenAI chat contract. Configured in the user settings, by hand or with "Add provider", which also
stores its key.
_Avoid_: profile, endpoint, backend, connection

**Reported usage**:
The token counts a provider reports for one reply, its prompt tokens and its completion tokens, which broke-code asks
every provider for. The header's tooltip shows those of the last reply of the conversation shown; they are never
saved. Not the estimate, which broke-code computes from characters before a request is sent.
_Avoid_: token count (alone), actual usage, real tokens

**Rate limit wait**:
The pause a chat request answered by HTTP 429 takes before it is sent again, until the reset the provider names,
else a doubling backoff from 10 seconds, never resending a request later than 5 minutes after its first 429. Stop ends it. Not Retry, which is
the user's, nor the usage field's resend.
_Avoid_: throttling, rate limiter, auto-retry

**Ratio**:
A model's characters per token, which the estimate divides a request's characters by. It starts at 4 and only goes
down, to the lowest a reply's reported usage gave, never under 2; kept per model of each provider, in memory only.
_Avoid_: tokenizer, chars ratio, compression

## Commands and skills

**Mention**:
A reference to a workspace file or folder typed as `@path` in a chat message, whose content is attached to
that message. A reserved mention is one whose path is exactly a reserved name, such as `@problems` (the errors and
warnings VS Code holds for the workspace files), `@diff` (the uncommitted changes of their tracked files), or
`@selection` (the selected text of the active editor, with its file and line range): it is read from the editor, never
from a path, and a file of that name is mentioned as `@./<name>`.
_Avoid_: context item, attachment, reference

**PDF text**:
The selectable text of a `.pdf` file, page by page under `[page N of T]` lines, that a mention or `read_file` reads in
place of the file's bytes. macOS PDFKit extracts it in a child process under a sandbox that limits it; a scan has
none, since no text recognition runs, and its mention shows "no selectable text" (`noSelectableText`).
_Avoid_: OCR, PDF conversion, PDF content

**Draft**:
The text in the chat's message box, not sent yet, with the paths picked in it. "Add selection to chat" and the quick fix
"Fix with broke-code" edit it from the editor and never send it. Quote appends the text selected in an answer to it as
a Markdown quote. In a blank box, ArrowUp recalls the earlier messages of the conversation into it, newest first, and
ArrowDown goes back.
_Avoid_: prompt, input

**Skill**:
A named set of instructions, stored as a `SKILL.md` file, that the model or the user can load into the
conversation.
_Avoid_: plugin, prompt template, custom command

**Loaded skill**:
A skill the model or the user loaded in this conversation, the model with `load_skill`, the user with `/<name>`: the
conversation holds its instructions, and the read tools may read its folder until the conversation ends. After a
summary, a skill loaded before it keeps its folder readable, but its instructions are no longer sent, so the model's
next `load_skill` of it returns them again. A folder outside the workspace stays read-only to the file tools (an
approved command is held to no folder); a workspace skill's folder follows the workspace rules.
_Avoid_: active skill, enabled skill

**Personal skill**:
A skill in `~/.agents/skills/`, available in every workspace; a workspace skill of the same name hides it.
_Avoid_: global skill, user skill

**Workspace skill**:
A skill in a workspace folder's `.agents/skills/`, shared with the repository; the first workspace folder wins
over a later one with the same name.
_Avoid_: project skill, local skill

**Slash command**:
A word starting with `/` typed in the chat box: either a built-in action or the name of a skill to load.
_Avoid_: command, shortcut

**Summary**:
A reply in which the model summarizes the conversation so far: the user asks for it with `/compact`, or, with
automatic compaction on, an agent turn asks for it itself when its next request would not fit the context. Once it
ends with text, every later request sends the summary in place of everything before it, an automatic one followed by
the turn's user message; the earlier entries stay in the chat and the saved conversation, marked as no longer sent. A
summary that fails, is stopped, or comes back empty changes nothing.
_Avoid_: compaction (for the reply itself), recap, condensed history

**Automatic compaction**:
The opt-in user setting `brokeCode.autoCompact`: an agent turn that would stop on a full context asks for a summary
instead, at most once per request, and goes on.
_Avoid_: auto-summarization, auto-compact mode

## Source control

**Generated commit message**:
A commit message the model writes from the staged diff of a git repository, at the user's click in the Source Control
view, with the provider and model selected in the chat. It is written to the commit input box once the reply has
ended; it is no agent turn and belongs to no conversation.
_Avoid_: AI commit, commit suggestion, auto-commit

## Editor

**Edit selection**:
A rewrite of the editor's selection by the model selected in the chat, in one request, from an instruction the user
types, or the fixed instruction of a preset: "Refactor selection", "Add documentation comments", "Add types". It shows as a diff with Accept and Reject; Accept edits the open document, without saving, in one Undo, and only when nothing changed at or
above the end of the selection since the command started. It is no
agent turn and belongs to no conversation.
_Avoid_: inline edit, inline completion, quick edit

**Markdown conversion**:
The Markdown the model selected in the chat writes from the whole text of a local `.html` or `.htm` file, at the user's
"Convert to Markdown", in one request. It opens in a new unsaved editor for the user to read and save; the HTML file
is never changed. It is no agent turn and belongs to no conversation.
_Avoid_: HTML import, HTML export, web clipping
