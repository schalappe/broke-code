# Module map

This file says which file holds which responsibility. Update it when a module gains or loses one.

- `GLOSSARY.md`: the domain terms (body tool call, harness, agent turn, tool step, provider, skill, slash command,
  mention). Code and docs use these names.
- `docs/adr/`: architecture decision records.
- `PRODUCT.md`: the product record: who the extension is for, what it is for, its constraints, and the principles
  that settle a conflict between two qualities. Read it before a product or interface decision.
- `DESIGN.md`: the design rules of the chat panel, written from `src/webview/styles.css`: the token layer, the two
  fonts, spacing and radii, the high-contrast rule, the look of each state, motion, and the keyboard and focus rules.
  Read it before changing the panel's markup or styles.
- `src/core/`: modules that import nothing from `vscode`: settings parsing (`providers.ts`: each provider's `nativeToolCalls` from `"toolCalls": "native"`; `readCandidate`, how the
  parser reads a new entry appended to the setting, the one rule of what may be added), the "Add provider" flow
  (`addProvider.ts`: the Ollama preset, the input boxes' validation, the key then the setting, over ports the host
  fills), the API key shape check, the provider
  HTTP client (`client.ts`: the request body with the reasoning effort and the usage field, a native request's `tools` and its messages' `tool_calls` and `tool` results, the reply's native calls put together by index (ADR 0009), its one resend without it after a 400 or 422, the
  rate limit wait's sleeps and sends after a 429, the reply's reported usage in its outcome, and the API key echoed in an error replaced by `[API key]` before the 500-character display cut, once where every error leaves; `collectReply`, one reply read whole for the commit message and "Edit
  selection"), the rate limit wait's rules (`rateLimit.ts`: the reset a 429 names, the backoff, the 5-minute deadline, how long a 429 body is read for its reset), the
  provider support memory (`providerSupport.ts`: `ProviderSupport`,
  per provider name, base URL, and model, whether the usage field is taken and the characters per token the replies'
  reported usage taught; one instance, made by the host, shared by the chat controller, the commit message, and
  "Edit selection"), the CA trust and certificate error classification (`tls.ts`), the SSE reader, the typed provider
  errors and their wording (`providerError.ts`: `describeProviderError` with a translator, for the panel and the
  host's notifications), the sentences of a halted turn, of a check command that did not pass, and of an empty summary
  (`turnEndText.ts`: `describeHalt`, `describeCheckFailure`, and `describeEmptySummary` with a translator, for the panel and the host's notifications), the turn notifications
  (`notifications.ts`: `TurnEvent`, what the chat controller reports through its optional `turnEvents` port;
  `notifyTurnEvent`, at most one notification per event from the view's visibility, the window's focus, and the user
  value of `brokeCode.notifications`, its severity and text, a command cut to its first line, and "Show chat" over the
  host's ports), the generated commit message (`commitMessage.ts`: the request's system prompt, the diff cut to
  the context threshold, the reply's cleaning, and `CommitMessageGenerator`, the command over its git, provider
  request, and user interface ports), "Edit selection" (`editSelection.ts`: `composeEditRequest`, the request's
  system prompt and the lines around the selection cut to the context threshold, half and half then pooled;
  `cleanEditReply`, the reply's reasoning, one wrapping fence, the re-based indentation, and line breaks;
  `requestPath`, the document's name in the request; `isWritableDocument`, the writable check of the active editor's
  document; `EDIT_SCHEME`, the scheme of its diff's sides; `EDIT_PRESETS`
  and `editInstruction`, the three presets' fixed instructions by command and each command's instruction; and
  `SelectionEditor`, the command and its presets over its provider request, document, diff, and user interface ports: the checks in
  order, the caller's instruction, the change watch of the document from the read to the run's end, the document read
  again before the request, one run per document, Accept's check of the watch and of the text through the range's end
  and one edit, Reject, a closed tab,
  and dispose), "Convert to Markdown" (`markdownConversion.ts`: `CONVERSION_PROMPT`; `composeConversionRequest`,
  the HTML sent whole within half the model's context, or refused; `cleanMarkdownReply`, line breaks and blank edges
  only, the rest kept as written; `isConvertible`, a `file` document whose extension is `.html` or `.htm`; and
  `MarkdownConverter`, the command over its provider request and user interface ports: the checks in order, one run
  per document and `MAX_RUNNING_CONVERSIONS` in all, then the length within `SOURCE_MAX_LENGTH`, before the text is
  copied, the reply's content read raw (`StreamChatOptions.rawContent`), the filtered or truncated reply refused, Cancel and dispose opening nothing), the chat controller (conversation state, the agent turn loop with its tool runner, a reply read as a body or a native call (`readBodyReply`, `readNativeReply`), instruction reader, and
  skill reader ports, its limits source and step limits, the context budget check, the usage display with the last reported usage (`ContextUsage.reported`), streaming, Stop, saving, reopen, delete,
  the queue of messages sent while a reply is in flight, with `mayStartTurn`, the one check a send, `/compact`, the
  queue, Retry, Continue, and "Implement in ... mode" share, Retry and Continue (`retry`, `continueTurn`, over `startTurn` and `removeFrom`), leaving Plan from a plan's final answer (`implementPlan`, over `startTurn`), a
  send replacing the last turn (`send`'s `replaces`, Edit, over the same checks and `removeFrom`), and "Undo changes": each turn's `RecordedChanges` on `ToolContext.changes`, the held turn with its
  write steps by file, and `undoChanges` over the `UndoHost` port, which marks the steps of the files put back; and
  "Changed files": the held turn's rows in `ChatState.changedFiles`, named at each recorded write, and
  `openChangeDiff` and the closing of the diffs of files no longer held over the `ChangeDiffHost` port; and Code Mode:
  the send's one decision over the `CodeModePort` (`ChatPorts.codeMode`), the script in flight (`ScriptRun`), whose
  completed inner steps it projects into `ChatState.scriptSteps` and each save, and `runInnerCall`, an inner call run
  and recorded as a direct one, awaited to its end even once aborted, which keeps the step of a write that landed
  after its script's end and changes nothing after Stop, its step bounded to its trace (`innerStepTrace`) as `runCall`
  builds it; and `runFollowingReads`, the reads after the first of a run, shown live in `ChatState.readRun`), the line
  counts of a change (`lineDiff.ts`: `lineDiffCount`, a minimal line diff within `LINE_DIFF_WORK_LIMIT`), the
  "Changed files" diffs (`turnDiffs.ts`: `TurnDiffs`, the `ChangeDiffHost` over a `TurnDiffEditor` port, with the
  left sides' text, the existence check, the error wording, an open cancelled when its file is closed meanwhile;
  `BEFORE_TURN_SCHEME`, their left side's scheme; `closeTurnDiffs`, which tabs to close), the conversation record
  (`conversation.ts`: version 2, its validation on load, title, id, the summary file's shape, `filterConversations`, the
  History title filter, `shownAnswer`, an answer as the chat shows it, and `conversationExcerpt`, History's content match
  of one record and its excerpt), its store
  (`conversationStore.ts`: a record and a summary file per conversation, the list from the summaries, reads, writes,
  and deletes in call order, and `search`, History's content search: one record read at a time through the queue,
  stopped by a newer search, unreadable records counted; `answerConversationSearch`, the host's answer to it, an
  unexpected failure logged and counted), and the store's file access (`conversationFiles.ts`:
  the file port, and its implementation over a local directory with `node:fs`: missing versus failed, regular files
  only, atomic writes, leftover temporary files), the dialog queue, the host-webview message
  protocol and its validation (and `sendWouldAct`, the panel's one "Send would act" check; `searchNeedle`, History's
  content search needle and whether it is searchable; `send`'s optional
  `replaces`, and `retry` and `continueTurn`, each carrying `ShownEntries`, the conversation and entries count the
  panel showed), the model list (`modelList.ts`: `emptyModelsLabel`, why the list is empty, for the
  header's select and the Quick Pick; `modelChoices`, the rows `/model` opens; `chooseModel`, the `/model` pick over a
  pick port the host fills with `showQuickPick`), workspace file access (`workspaceFiles.ts`: the inside-workspace check and its read-only
  roots (the loaded skills' folders outside the workspace and the command output folder, for reads only), capped reads, a PDF (`isPdfPath`) read as its PDF text on request (`pdf`) and as binary otherwise, one-level listings, line truncation and `cutLineRange`, the line range `read_file` shows, the write boundary (which refuses a PDF) and atomic writes, `removeWorkspaceFile`, the remove with the write's checks, with `node:fs`), mentions (`mentions.ts`: token detection, picked and typed
  mentions merged, reading, the text the model receives, and `cutToMentionCaps`, the cut of a reserved mention's text),
  the PDF text (`pdfText.ts`: `readPdfText`, the slots that bound simultaneous PDF reads and their wait, Stop,
  PDFKit run as `osascript` under `sandbox-exec` with `PDF_SANDBOX_PROFILE`, the checked bytes over stdin, its time
  and output caps, the page text clipped natively before it crosses into JavaScript, the check of its answer, and its
  causes; `pagedText`, the page lines, the 1 MiB and 2,000-page
  cuts, and the cut note kept apart from the extracted lines),
  the reserved mentions (`reservedMentions.ts`: `RESERVED_MENTIONS`, the table a new name is added to, `MentionKind`,
  `NOTHING_TO_ATTACH`, the statuses of a neutral chip, and
  `pickedPath`, the `@./<name>` a menu pick inserts), the
  mention reader the host builds (`mentionReader.ts`: a reserved name to its reader over its host source, any other
  path to `readMention`, a PDF as its PDF text), `@problems` (`problems.ts`: the raw `Diagnostic` the host's `DiagnosticsReader` returns, and
  `readProblems`, the filter, order, line format, and caps; also `workspacePath`, an absolute path as the file index
  writes it), `@diff` (`diff.ts`: the raw `FolderDiff` per workspace folder the host's `DiffReader` returns, and
  `readDiff`, the status, the multi-root layout, the failed folders of a partial diff, and caps), the Git API lookup
  (`git.ts`: `lookUpGit` over the extension handle the host passes, its availability checks and its wait for
  `initialized` with an injectable timeout, the structural typing of the members used, `gitDiffReader`, the
  `@diff` port, with the repository-relative literal pathspec and git's `stderr` as the cause, and `diffWithoutPdfs`,
  the one reader of a diff bound for a provider, `@diff`'s and the commit message's: the Git extension's git run
  directly, every PDF left out by one exclude pathspec and named in a note, the repository's textconv and submodule
  settings overridden, each git run's output and time capped and killed by Stop or Cancel), `@selection` (`selection.ts`: the raw `EditorSelection` the
  host's `SelectionReader` returns, `editorSelection`, that record from a structural text editor, and `readSelection`, the workspace check, the line range, and the caps), the quick fix "Fix with broke-code" (`quickFix.ts`: `fixDraft`, the
  diagnostics it is offered on and the draft it fills, and `parseDiagnostic`, the check of its command's argument), the editor drafts on their way to the webview
  (`draftQueue.ts`: `DraftQueue`, an editor draft queued once the chat shows, a returned queued text at once (`queue`),
  delivered in order and once, kept when a post fails), where a
  message holds Markdown code
  (`markdownCode.ts`; also `remarkFenceClosed`, the remark plugin marking a fenced block whose closing fence the parser read,
  `hasTextAfter`, whether rendered text follows a block, and `codeBlockText`,
  the text Copy and Insert at cursor take), Insert at cursor (`insertCode.ts`: `insertCode` over an editor port the
  host fills with `window.activeTextEditor`: no editor, edit refused, failed, or done), the menu logic (`suggestions.ts`: the `@` token at the caret, index entries,
  filtering, the index exclusions; the `/` token at the start of the message, `BUILT_IN_COMMANDS`, `builtInCommand`, the built-in
  command a message runs, which the composer runs and the controller never queues, the slash command filter), the menu's file index (`fileIndex.ts`: one scan shared until a file
  changes, behind a scan port), the request history (`history.ts`: `toHistory`, the history a request sends, native when its budget holds `tools` (a call and its `tool` result, unique ids, a result written for a call with none) and native calls as body text otherwise, a reply's tool group (`toolGroup`,
  `groupOwner`, which the webview renders too, with `laterReads`, the other steps of a run of reads) as one step, the script's result with its undo lines or the result it
  writes for a stopped script, never a step a script made, the
  oldest tool results left out when it would fill the context; `historyStart`, the last `done` summary it starts at,
  which the webview reads for the "no longer sent" mark; `isAutomaticSummary`, a summary the turn ran itself, told by
  the reply after it, and `sentEntries`, the entries the history sends, the message an automatic summary quotes
  included; `summaryHistory` and `SUMMARY_REQUEST`, the summary request's
  history; `resultLineCount`, the step row's line count, and `stepResultLines`, which reads the whole count from a cut
  inner step; and `innerStepTrace`, the trace an inner step keeps: its `NAME_ARGUMENTS` whole up to `NAME_ARGUMENT_CHARS` each, the rest within `INNER_STEP_CHARS`), the body tool call parser (`toolCalls.ts`: `ToolSpec`, the first call-shaped block, `followingReads`, the rest of a run of reads, `CALL_WRAPPERS`, a forged
  result before the call, `replyCut`, the stream's cut, malformed-call messages, `exampleCall`, the example call the prompt and those messages show; for native calls, `toolDefinitions`, `readNativeCall`, `toolTagName`, and `bodyCallBlock`), the error a read of a run gets when its result would fill the context (`readRun.ts`), the system prompt composer (`systemPrompt.ts`: role, the Plan paragraph, call format, rules, tools (a native request: neither format nor tool list, and its own rules),
  skills, instruction files; `composeSummaryPrompt`, the summary request's own prompt; `offeredTools`, the tools a send
  offers, and `PLAN_BLOCKED_TOOLS`), the turn limits (`limits.ts`: `brokeCode.maxToolSteps`, `brokeCode.contextSizes`, and `brokeCode.autoCompact` parsing,
  `userLimits`, their user values only, `StepCount`, the one step count of a turn, which direct calls and a script's
  calls share,
  the token estimate at a model's characters per token and the most characters that fit, exact in tenths,
  `resultBudget`, the most characters of one tool result, the
  context-full threshold, the typed size check, and `brokeCode.commandTimeoutSeconds` parsing), the failure-loop
  detector (`failureLoop.ts`: `FailureLoopTracker`, `MAX_REPEATED_ERRORS`, and `REPEATED_ERROR_NUDGE`, which nudges on
  the second matching tool error, reads between them or not, and halts on the third with `repeatedErrors`;
  `MAX_REPEATED_READS` and `REPEATED_READ_NUDGE`, a note on the third identical read in a row and a halt on the fifth
  with `repeatedReads`; `chatController.ts` starts a new tracker on a user's rejection instead of recording it),
  the command tool (`commands.ts`: `RUN_COMMAND_TOOL`, `runCommandTool` checks the call and the folder and asks the
  approval, `runCommand` runs an approved command in its own process group with an injected shell and timeout, and,
  when given (the eval bench only), `environment`, the child's whole environment in place of the host's, and
  `launcher`, a program and its arguments placed before `<shell> -c <command>`, and
  `commandShell` picks the shell), its output (`commandOutput.ts`: `CapturedOutput` keeps the start and end of a stream
  in 1 MiB and cuts it for the result, `outputSections` shares the result's room between stdout and stderr, `CommandOutputFiles` is the port a cut output is saved through, and
  `TemporaryOutputFiles` saves it in the window's temporary folder), the cut of a result to its budget
  (`resultBudget.ts`: `fitResult`, which counts the header and notice too, `firstLines`, `leadingLines`, and the cut of one long line), and the read tools (`tools.ts`: `list_files` over the mention reader, `read_file` over the same read and its own line range, header, and notice, `search`
  over ripgrep with its candidate paths, PDF files left out (`SKIP_PDF_ARGS`, `isPdfPath`), bounded `ok` or `error` results, each also reaching the loaded skills' folders
  by absolute path), the write tools (`writeTools.ts`:
  `write_file` and `edit_file` plan a change `{ path, target, before, after }` and never write; an applier port writes
  it, `fileApplier` straight to disk for the tests and the eval, `approvalApplier` around it in the extension: the
  unsaved-editor check, the approval request, then the write; an applier's result carries `written`, the file's real
  path, only when that change was written), the error report of a written change (`errorReport.ts`: `reportingApplier`
  around the approval and the write, `ErrorWatch`, which asks for the errors of a TypeScript or JavaScript file and waits
  for those of another language to settle, with an injectable clock, and the `FileDiagnostics` port the host fills), the recorded changes (`recordedChanges.ts`: `recordingApplier`, opt-in,
  records into `RecordedChanges` each change its applier reports `written`, one `RecordedFile` per file, calling its
  `onRecord` with that file after each; `has`, whether a file is still in the set;
  `RecordedChanges.restore`, the per-file restore over the workspace roots and an unsaved-changes port, each file
  `restored`, `removed`, or `skipped` with its `RestoreRefusal`, as `UndoneFile` in `protocol.ts` plus the file's real
  path), the chat's palette commands (`chatCommands.ts`: `CHAT_COMMANDS`, the `when` context `chatContext` derives from
  the state, and `runChatCommand`, which acts on the request open as its button does), the approval seam (`approval.ts`:
  the request a tool makes, with a write's line counts, the preview it opens and shows again, the decision it gets, the
  rejection text, and the decisions of the editor side: which change diffs to close,
  the unsaved-editor check over the open documents, the mode setting from its user value), Full access
  (`fullAccess.ts`: the denied commands and their match, the sandbox profile and the launcher a sandboxed command runs
  with), the always-run commands (`alwaysRun.ts`: the entries in the workspace memento, read with validation, matched
  exactly, saved, and removed, and `manageAlwaysRun`, the list that removes them, over ports; the controller decides when
  one applies), the check command (`checkCommand.ts`: its workspace storage, `checkCommand` and `saveCheckCommand`,
  `MAX_CHECKS`, the texts its step holds, `isCheckStep`, `lastCheck`, and `endingCheck`, the last check of the turn a
  reply ends; the controller's `runCheck` runs it), the question tool
  (`askUser.ts`: `ASK_USER_TOOL`, `askUser` checks the question and the options and asks the run context's
  `requestAnswer`, the request beside the approval request; the answer, or a cancellation on Stop), the
  tool runner (`toolRunner.ts`: the read and write tools over the
  workspace folders, the read tools also over the run's `skillRoots` and the command output folder, each write handed to the applier the host builds
  for the run, `run_command` with the command environment the host passes, read at each call, `load_skill` over
  the run's `skills`, `ask_user` only when its caller turns it on, which the extension does, and the eval bench but
  for its baseline run, and `run_script` never listed, run only with the script environment and inner calls the turn
  gives a send that offered it), Code Mode (`script.ts`: `RUN_SCRIPT_TOOL`; `runScript` runs the model's JavaScript in
  a child process, the extension host's own executable as Node or the bench's bun, under `sandbox-exec` with the
  default-deny `scriptSandboxProfile`, behind `/bin/sh`'s `ulimit -t`, which fails closed, talking JSON Lines with
  `SCRIPT_BOOTSTRAP`, which runs the script in a `node:vm` context; the host checks each call the script asks for
  (`admit`, the `blocked` tools that only refuse, Plan's, then `MAX_QUEUED_ARGUMENT_CHARS`, the arguments of the
  calls waiting, then a step of the turn's count, `InnerCalls.steps`, refused with `stepLimitRefusal` when none is
  left, all before the call queues), runs the calls one at a time through the run context's
  `innerCalls`, which the controller's `runCall` approves and records as steps marked `fromScript`, a `read_file`
  among them handing the script the file's raw text (`ToolResult.forScript`), and enforces
  `SCRIPT_RUN_MS`, `MAX_SCRIPT_OUTPUT`, `SCRIPT_MEMORY_BYTES` (read with
  `ps`), and `SCRIPT_CPU_SECONDS`, aborting the calls a script left once it ends and killing a child that does not
  exit then; `scriptProblem`, the runtime
  probe, a round trip through a stub tool within `SCRIPT_PROBE_MS`; the measured profile is in `docs/eval.md`; and
  `codeMode.ts`: `codeModeSetting`, the setting from its user value only, `hostScriptEnv`, the extension host's
  executable and its app bundle's frameworks as the script runtime, and `CodeModeSwitch`, the per-window probe and the
  once-per-send decision the controller asks through `ChatPorts.codeMode`), the task list (`taskList.ts`:
  `taskListSetting`, the setting from its user value only; `UPDATE_TASKS_TOOL` and `updateTasks`, never listed by the
  tool runner, offered by the turn when `ChatPorts.taskList` says so; `currentTaskList`, the current list derived from
  the entries, for the panel and the requests; `taskListText`, the text `toHistory` ends a request with), the
  instruction files
  (`instructions.ts`: `~/.agents/AGENTS.md`, then each workspace folder's `AGENTS.md`, under the mention caps), and the
  skills (`skills.ts`: discovery in `~/.agents/skills/` and each workspace folder's `.agents/skills/`, the frontmatter
  subset, validation, precedence, warnings, the line the extension logs at each send; `LOAD_SKILL_TOOL`, `loadSkill`
  for the model's call, `findSlashSkill`, the skill a `/<name> args` message loads, `loadSkillText`, the load result
  whoever loads, the user's arguments substituted or appended, and `answerSkillQuery`, the `/` menu's answer). the last turn's actions (`lastTurn.ts`: `lastTurnActions`, whether the last turn offers Retry and Continue and
  under which reply; `unrevertedEffects`, the applied writes and run commands (Run, or the auto-approval of Full access or of an always-run command) a removal from an index leaves on disk;
  `CONTINUE_TEXT`; `hasFinalAnswer`, whether the conversation ends on a final answer, which "Implement in ... mode"
  needs, and `IMPLEMENT_PLAN_TEXT`). `markdownCode.ts`, `suggestions.ts`, `reservedMentions.ts`, `modelList.ts`, `conversation.ts`,
  `history.ts`, `lastTurn.ts`, `checkCommand.ts`, `providerError.ts`, and `turnEndText.ts` import nothing from
  `node:`, since the webview loads them. Unit tests sit next to them as `*.test.ts`, because `bun test` cannot load `vscode`. `tlsFixture.ts`
  generates test certificates with `/usr/bin/openssl` at test time; no private key is committed. `pdfFixture.ts`
  writes the test PDFs by hand and encrypts one with PDFKit at test time; no PDF is committed.
  `conversationFixture.ts` is the in-memory conversation file port for tests.
- `src/extension/`: the extension host glue (activation, the mention reader with the diagnostics `@problems` reads,
  `vscode.languages.getDiagnostics()` as raw records, the git diffs `@diff` reads, through the Git API lookup the
  commit message command shares, `git.ts` passing the core's `lookUpGit` the `vscode.git` extension and building
  `gitDiffs` with `Uri.file`),
  and the selection `@selection` reads, the primary selection of `window.activeTextEditor` as a raw record through the core's `editorSelection`, webview
  view, API keys in `SecretStorage` and their dialog
  queue, the "Add provider" flow's Quick Pick, input boxes, and settings write in `addProvider.ts`, the
  file index's `findFiles` scan and watcher in `fileIndex.ts`, the turn limits and the command timeout from the user
  settings and the "Set context size" input box in `contextSizes.ts`, the "Set the check command" input box in
  `checkCommand.ts`, the tool runner's wiring (the ripgrep candidates
  from `vscode.env.appRoot` and `PATH`, the write tools behind `approvalApplier` around `recordingApplier`, all inside `reportingApplier` over what `fileDiagnostics.ts` reads: the documents, their diagnostics, and the answers of the TypeScript extension's `typescript.tsserverRequest` command, the `undo` port over the workspace folders
  and `hasUnsavedChanges`, the command shell from
  `vscode.env.shell`, `$SHELL`, or `/bin/sh`), Code Mode's wiring (the `brokeCode.codeMode` user value, `process.execPath`
  to the core's `hostScriptEnv`, the probe's warning notification, and the setting's change dropping the probe), the
  `brokeCode.taskList` user value, the
  write approval's editor side in
  `approval.ts` (the diff preview over `vscode.diff` and a content provider, the tabs, documents, and
  `brokeCode.mode` and `brokeCode.deniedCommands` values it feeds the core decisions, and `writeSettingMode`, the user
  value the mode selector writes), the "Changed files" diffs in `turnDiffs.ts` (`registerTurnDiffs`: the core `TurnDiffs` over
  `vscode.diff`, `stat`, the tabs, and the error notifications, and the content provider of its left sides), the turn
  notifications in `notifications.ts` (`turnNotifier`: the core `notifyTurnEvent` over the chat view's visibility,
  `window.state.focused`, the `brokeCode.notifications` values, VS Code's messages, and the view's focus command), the instruction reader and the skill reader from the home folder and the workspace folders, the latter logging the
  skills of each send, and the same discovery, unlogged, for the `/` menu's `querySkills`; `chatView.ts` answers
  History's `searchConversations` through the action `extension.ts` binds to `answerConversationSearch` over the
  controller's listed conversations, opens the
  Quick Pick of `chooseModel`, runs `insertCode` over the active text editor, shows a failed mode write or always-run save, sets the
  palette commands' context keys from each published state (`ChatContextKeys`), and wires the
  `DraftQueue` to the view's focus command and `postMessage` (`insertDraft`); `extension.ts` registers `broke-code.focusChat`, `broke-code.addSelectionToChat`,
  `broke-code.fixDiagnostic`, `broke-code.manageAlwaysRun` (the core `manageAlwaysRun` over the Quick Pick and the
  workspace memento), the chat's palette commands (`CHAT_COMMANDS`), and the code action provider of the quick fix; `commitMessage.ts` registers `broke-code.generateCommitMessage`, its git port over the
  built-in Git extension's API, the repository Quick Pick, the replace question, the progress notification, and the
  notifications; `progress.ts` holds the cancellable progress notification the commands outside the chat run their
  request under; `markdownConversion.ts` registers `broke-code.convertToMarkdown`: the active editor's document, its
  size checked using its line count and end offset before copying its text, unsaved changes included, any argument
  ignored, the progress notification, and the result opened as a new
  untitled Markdown document; `editSelection.ts` registers `broke-code.editSelection`, its presets `broke-code.refactorSelection`,
  `broke-code.documentSelection`, and `broke-code.typeSelection`, and the diff's `broke-code.acceptEdit` and
  `broke-code.rejectEdit`: the active editor read with the writable check, the instruction's input box, the progress
  notification, the diff's content provider of `EDIT_SCHEME`, the closing of its tabs and the watch of
  `tabGroups.onDidChangeTabs` for a tab the user closed, the change watch over `workspace.onDidChangeTextDocument`, and the edit as one `WorkspaceEdit` on the document's URI).
- `src/webview/`: the React chat panel and its CSS (`styles.css`: a token layer, then rules that consume it, every color
  from a `--vscode-*` variable; see `DESIGN.md`), the thread that carries a turn's tool steps as nodes, the latest
  user message in the theme's button colors and the earlier ones outlined (`Entry`'s `earlier`), tool step rows, the approval controls, the question block (`QuestionControls`: the open `ask_user` question, its options, the answer field, and Answer, posting `answer`), the mode selector after the message box (`ModeSelect`), the turn's actions row (`TurnActions`: Retry, its
  confirmation and Cancel, Continue, and "Implement in ... mode" under the last turn's reply, then "Undo changes" under the reply
  `ChatState.undo` names), Show change in the approval controls (posting `showChange`), Set context size in the header
  (`SetContextSize`), Edit under the last turn's user message and the replacing state's mark with Cancel (held by
  `App`, the composer's Send carrying it), "Changed files" under the reply `ChatState.undo` names (`ChangedFiles`, a
  button per row posting `openChangeDiff`), and the last undo's outcome (`UndoOutcome`), a script's rows (`ScriptRow`,
  then its inner steps one level in, `.script-steps`, from its tool group or, live, `ChatState.scriptSteps`, and a
  decision labelled from the inner call's request, `requestedCall`), and the answer's code blocks with Copy and Insert at cursor (`CodeBlock`,
  the `pre` override of the answer's renderer) included, and Quote under an answer whose text is selected (`Answer`,
  `holdsSelection`; the quoted text reaches the composer as `App` state beside Edit's draft). `SuggestionMenu.tsx` is the autocomplete list the `@` and
  `/` menus share, a row with an optional description; `composer.ts` holds the message box's decisions without React
  (the token at the caret, each menu's rows, what a key does, the recall of earlier messages with ArrowUp and
  ArrowDown (`RecallPlace`, `recallHolds`), what picking a `/` row does (`slashPick`), `applyDraft`,
  how a host draft (an editor entry point's, or queued texts returned as a `paragraph`) edits the message box's text,
  caret, and picked paths; `editDraft`, the draft Edit puts there; `quoteDraft`, what Quote puts there; `Replacing` and `stillReplacing`, the replacing
  state and when it ends). The queued messages render under the message box (`QueuedMessages`), the task list above it (`TaskList.tsx`). History is
  `ConversationList`: the title filter, then the content search (`useContentSearch`: the 300 ms wait, the request id,
  the latest answer), merged into title rows then content rows with their excerpt.
  `Root.tsx` is the panel's root: it posts `ready`, renders each state, and queues the `insertDraft` drafts for the
  message box; `main.tsx` mounts it. `turns.ts` groups the entries for rendering without React (`foldTurns`: each entry once,
  an ended turn's fold and its step counts by kind, one pass, paths cleaned lexically, a summary a boundary of its own), and `text.ts` words the fold's row (`describeFold`, a row that may wrap, its failed part apart with the failed tools), the step row
  (`mainArgument`, a `read_file` range after its path; `describeToolStep`, "undone" included; `describeScript`, a
  script's size), the live region's words (`describeAnnouncement`, a script by its size), and the undo's outcome (`describeUndoOutcome`, `describeUndoneFile`, each path a part of its own for the editor font,
  `describeUndoFailure`), and the header's usage line and its tooltip with the reported usage (`describeContextUsage`,
  `describeContextTitle`), a History row's date and message count (`describeRowDetails`), and a question's inline code
  (`splitInlineCode`).
- `src/l10n.test.ts`: checks that every `l10n.t` message has a French translation and that the
  `package.nls*.json` files match. `src/manifest.test.ts`: checks the manifest's editor menus: the `broke-code`
  submenu and the order and conditions of its six entries, the presets, Convert to Markdown, and Manage always-run commands in the Command Palette, and Accept and Reject on the edit
  diff's title bar only.
- `l10n/bundle.l10n.fr.json`, `package.nls.json`, `package.nls.fr.json`: French strings for the host and
  webview, and the English and French manifest strings. English messages are the keys of `l10n.t`.
- `scripts/build.ts`: `bun run build` writes the host bundle (`dist/extension.js`, CommonJS) and the webview
  bundle (`dist/webview/`).
- `scripts/next-version.ts`: computes the next release version from the commits since the last `v*` tag. The
  release workflow runs it as a CLI. Its tests sit next to it.
- `eval/`: the Ollama eval bench (`bun run eval`). `scenarios.ts` holds each scenario (fixture files, an optional
  fixture home folder, message, the files it must write with their exact text, an optional check of a turn that ended
  `done`, an optional answer to `ask_user`, `DEFAULT_ANSWER` when absent, an optional step limit of its own),
  `withoutAskUser` (the scenarios judged
  without the tool: `ask` on the workspace alone), and `judge`, the verdict and failure category of a run, which compares the workspace after the run with the
  fixture plus those writes; `run.ts` plays one run through the `ChatController` ports, with the read and write tools,
  `run_command`, `load_skill`, `ask_user` (unless the target leaves it out), `update_tasks` (under `--task-list`), and `run_script` (under `--code-mode`,
  run with `benchScriptEnv`) over a copy of the fixture under the
  system temporary directory, each write applied at once by `fileApplier` and recorded for the dump, each question
  answered at once with the scenario's answer, each command approved at once (rejected instead in a scenario with
  `rejectCommands`, as a user's Reject would) and run with `benchCommandEnv` (the
  allow-listed environment and `sandbox-exec` with `BENCH_SANDBOX_PROFILE` as the launcher, the run's real paths as
  its parameters), and the skills discovered in a copy of the fixture home, never the real one;
  `report.ts` formats the scores, the mean replies per run, and the runs that chained tools in one script
  (`repliesDone` and `chainedScript` of `scenarios.ts`), each failed run's detail through `printable`, which escapes
  the control characters a provider's text may hold, as `bench.ts` prints each run's line; `bench.ts` is the CLI (`sandboxProblem`, its check before any run; `--no-ask-user`, the baseline without the tool; `--code-mode`, `run_script` offered, with `benchScriptProblem`, its own check before any run over the core probe; `--task-list`, `update_tasks` offered), guarded by `import.meta.main` so `bun test` never starts it.
  Its unit tests sit next to them and need no Ollama.
- `media/`: `logo.png` (256 px), the extension icon on Open VSX and the Visual Studio Marketplace (`icon` in
  `package.json`; the registries refuse SVG), rendered from its source `logo.svg` with
  `rsvg-convert -w 256 media/logo.svg -o media/logo.png`; `icon.svg`, the same mark in one color (`currentColor`), the chat
  view's icon in the activity bar. The README shows `logo.png` at its top.
- `biome.jsonc`: the Biome linter and formatter settings. Markdown is excluded, because Biome's Markdown formatter
  breaks the YAML frontmatter of the ADRs.
- `.vscode/`: the launch configuration, Biome as the workspace formatter for TS, TSX, JSON, and CSS, and the Biome
  extension as a recommendation.
- `.github/workflows/ci.yml`: lint and format check, type check, unit tests, build, and a packaging dry run on macOS.
- `.github/workflows/release.yml`: the release on each push to `main`. The Marketplace Trusted Publishing
  policy fixes its file name.
- `README.md`: the user documentation, also shown on Open VSX and the Visual Studio Marketplace.
- `LICENSE`: MIT.
