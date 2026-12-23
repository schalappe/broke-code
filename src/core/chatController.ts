/**
 * @module chatController
 * Chat state owner: provider and model choice, model listing, agent turns (streamed replies, body tool calls, tool
 * steps, their approval requests, step limit, context budget), the queue of messages sent during a turn, context
 * usage, stop, "Undo changes" and "Changed files" over the latest turn that wrote a file, and the workspace's saved
 * conversations (new chat, reopen, delete). The conversation shown is saved when a message is sent, at most every 500 ms while a reply streams, when a
 * call starts, after each tool step and each call a script completes, and when the turn ends, so a reload or crash
 * loses at most the reply streaming. Code Mode's `run_script` is offered per send through the `codeMode` port, and
 * the task list's `update_tasks` through the `taskList` port.
 * vscode-free: host passes key store, workspace memento, mention reader, conversation store, tool runner, instruction
 * file reader, skill reader, limits source, the auto-approve setting's reader and writer, the undo's workspace
 * roots and unsaved check, the changed files' diff editor, and the provider support memory through ports. The usage
 * display carries the counts the last chat request of the conversation shown reported.
 */
import { type AlwaysRunEntry, alwaysRunSettled, isAlwaysRun, rememberAlwaysRun } from "./alwaysRun";
import type { ApprovalRequest, Decision, Preview, SettingMode } from "./approval";
import type { AnswerRequest, QuestionAnswer } from "./askUser";
import { CHECK_COMMAND, checkCommand, checkRequest, deniedCheckText, lastCheck, MAX_CHECKS } from "./checkCommand";
import { type ChatMessage, lateReasoning, listModels, type ProviderAccess, streamChat } from "./client";
import { RUN_COMMAND_TOOL } from "./commands";
import {
  CONVERSATION_VERSION,
  type ConversationRecord,
  type ConversationSummary,
  conversationsOverLimit,
  isConversationId,
  newConversationId,
  type StoredEntry,
  summarize,
} from "./conversation";
import type { ConversationStore } from "./conversationStore";
import { FailureLoopTracker, REPEATED_ERROR_NUDGE, REPEATED_READ_NUDGE } from "./failureLoop";
import { DEFAULT_DENIED_COMMANDS, deniedEntry } from "./fullAccess";
import { type HistoryBudget, historyStart, innerStepTrace, sentEntries, summaryHistory, toHistory } from "./history";
import { CONTINUE_TEXT, hasFinalAnswer, IMPLEMENT_PLAN_TEXT, type LastTurnActions, lastTurnActions } from "./lastTurn";
import {
  contextOf,
  DEFAULT_RATIO,
  estimateTokens,
  fillsContext,
  parseLimits,
  resultBudget,
  StepCount,
  type TurnLimits,
} from "./limits";
import { type LineCounts, lineDiffCount } from "./lineDiff";
import { composeUserMessage, findMentions, type MentionReader, type MentionResult, type ReadMention } from "./mentions";
import type { TurnEnd, TurnEvent } from "./notifications";
import { workspacePath } from "./problems";
import {
  type ChangedFile,
  type ChatEntry,
  type ChatState,
  type ContextUsage,
  type DraftInsert,
  type HaltReason,
  isReasoningEffort,
  isReplying,
  MAX_QUEUED_MESSAGES,
  type Mode,
  type NativeToolCall,
  type ReasoningEffort,
  type ReplyStatus,
  type ReportedUsage,
  type ShownEntries,
  type StepApproval,
  type StorageProblem,
  type UndoneFile,
  type UndoState,
} from "./protocol";
import type { ProviderSupport } from "./providerSupport";
import type { ParsedProviders, Provider } from "./providers";
import { resultNotReturned } from "./readRun";
import { RecordedChanges, type RecordedFile, type RestoreOutcome } from "./recordedChanges";
import { reservedMention } from "./reservedMentions";
import { type InnerCalls, RUN_SCRIPT_TOOL, RUN_SCRIPT_TOOL_WITH_TASKS, type ScriptEnv } from "./script";
import { SerialQueue } from "./serialQueue";
import { findSlashSkill, loadSkillText, type SkillDiscovery } from "./skills";
import { builtInCommand } from "./suggestions";
import {
  composeSummaryPrompt,
  composeSystemPrompt,
  type InstructionFile,
  offeredTools,
  PLAN_BLOCKED_TOOLS,
  type Skill,
} from "./systemPrompt";
import { currentTaskList, taskListText, UPDATE_TASKS_TOOL } from "./taskList";
import {
  type BodyCall,
  EMPTY_REPLY,
  followingReads,
  type ParsedReply,
  parseToolCall,
  readNativeCall,
  replyCut,
  type ToolDefinition,
  type ToolSpec,
  toolDefinitions,
  toolTagName,
} from "./toolCalls";
import { stopped, type ToolCall, type ToolResult } from "./tools";
import { realWorkspaceRoots, type WorkspaceRoot } from "./workspaceFiles";

/** API key lookup. `undefined` = no key; must not reject. */
export type KeyStore = { get(provider: string): Promise<string | undefined> };

/** Per-workspace storage; `vscode.Memento` fits. */
export type ChoiceStore = {
  get<T>(key: string): T | undefined;
  update(key: string, value: unknown): PromiseLike<void>;
};

/**
 * A reply in flight as `runReply` hands it to its body. `reply`: the entry `settle` ends, which an agent turn moves to
 * each new reply or summary it appends. `signal`: aborted by Stop, navigation, and a provider change. `settle`: ends
 * `reply` with its status (and halt reason), publishes, hands the save to the store, and returns the status.
 */
type ReplyRun = {
  reply: ChatEntry & { role: "assistant" };
  readonly signal: AbortSignal;
  settle(status: ReplyStatus, haltReason?: HaltReason): ReplyStatus;
};

/**
 * What a tool run gets from its turn. `signal`: Stop; the turn does not wait for a run that ignores it.
 * `requestApproval`: asks the user to accept or reject what the call is about to do, and settles with the decision.
 * The request shows in `ChatState.approval` with its preview open until the user decides; Stop, and the navigation
 * that stops the reply, cancel it and close the preview. A write is accepted at once, without a preview, while the
 * auto-approve setting is on; a command waits, except in Full access or when it is always run. Rejects only when the
 * preview cannot open, or when another request of the run is still open. `requestAnswer`: asks the user the `ask_user` question, and settles with the
 * answer. The question shows in `ChatState.question` until the user answers; Stop, and the navigation that stops the
 * reply, cancel it. Rejects only when another request of the run is still open. `skills`: the valid skills the send
 * discovered. `skillRoots`: the real folders of the skills loaded in the conversation, the ones the read tools may
 * also read, derived at each call (see `loadedSkillRoots`), so a load earlier in the turn counts. `sentSkillRoots`: those of them loaded in the history
 * sent, from the last summary on (see `historyStart`): `load_skill` answers "already loaded" for these only, since the
 * text of an earlier load is no longer sent. `changes`: the turn's record of written files, which the host's applier
 * records into (`recordingApplier`) so "Undo changes" can restore them; an applier that ignores it (the eval's) makes
 * the turn hold nothing. `innerCalls` and `scriptEnv`: how a `run_script` script's calls run, each approved and
 * recorded by the turn as a direct call is (`runCall`), and the runtime its script runs with; given together to the
 * `run_script` call of a send that offered it (`ChatPorts.codeMode`), never to another call or to a call a script made.
 * `fromScript`: set on a call a script made, so a tool may give the script a value of its own (`ToolResult.forScript`).
 * `resultBudget`: the most characters the call's result may hold (`resultBudget` in `limits.ts`), computed once per
 * call; absent on a call a script made, whose result never goes to the model.
 */
export type ToolContext = {
  signal: AbortSignal;
  requestApproval: (request: ApprovalRequest) => Promise<Decision>;
  requestAnswer: (request: AnswerRequest) => Promise<QuestionAnswer>;
  skills: readonly Skill[];
  skillRoots: readonly string[];
  sentSkillRoots: readonly string[];
  changes: RecordedChanges;
  innerCalls?: InnerCalls;
  scriptEnv?: ScriptEnv;
  fromScript?: true;
  resultBudget?: number;
};

/**
 * Runs body tool calls. `tools`: what the system prompt lists and the parser accepts, but `load_skill`, offered only
 * while a skill is listed to the model (see `offeredTools`). `run` must not reject.
 */
export type ToolRunner = {
  tools: readonly ToolSpec[];
  run(call: ToolCall, context: ToolContext): Promise<ToolResult>;
};

/**
 * Reads the instruction files for the system prompt, in prompt order, at each send. A missing file is left out; one
 * that cannot be read is logged and left out. Must not reject.
 */
export type InstructionReader = { read(): Promise<InstructionFile[]> };

/**
 * Discovers the skills at each send: the valid ones for the system prompt, a warning per skipped one for the panel.
 * Must not reject.
 */
export type SkillReader = { read(): Promise<SkillDiscovery> };

/**
 * What "Undo changes" needs from the host: the workspace folders now, and whether an editor holds unsaved changes to a
 * file, the write approval's check, which must not reject.
 */
export type UndoHost = {
  roots(): WorkspaceRoot[];
  hasUnsavedChanges(target: string): Promise<boolean>;
};

/**
 * A held file's diff as "Changed files" opens it: `path`, the row's displayed path, for the title; `realPath`, the
 * file, its right side; `original`, its text before the turn, its left side, `undefined` for a file the turn created.
 */
export type HeldFileDiff = { path: string; realPath: string; original: string | undefined };

/**
 * The editor's diff of a held file, for "Changed files". `open`: shows `file`'s diff, or its own error when the file no
 * longer exists or the diff cannot open; must not reject. `close`: closes the diffs of the files at `realPaths`, which
 * left the held turn; must not throw.
 */
export type ChangeDiffHost = {
  open(file: HeldFileDiff): Promise<void>;
  close(realPaths: readonly string[]): void;
};

/** The current turn limits, from the user settings. Must not throw. */
export type LimitsSource = { read(): TurnLimits };

/**
 * What the controller needs from the host. `limits`: absent gives the defaults (50 steps, 32,768 tokens for every
 * model). `settingMode`: the mode setting, read at each approval request, so a change reaches the next write
 * or command of a turn in flight; absent or throwing means Ask. It also gives `ChatState.mode`, read at `modeChanged`
 * and after each `setMode`. `writeSettingMode`: writes the user value of that setting; rejects when the write fails;
 * absent, every write fails. `deniedCommands`: the commands Full access refuses and "Always run" never covers, read at
 * each command; absent or throwing gives the defaults. `returnDraft`: puts a `paragraph` draft in the message box, delivered when the panel can take it: the queued
 * texts the controller takes out without sending them, or refuses to queue, so nothing typed is lost; absent, each is
 * logged as lost. `undo`: what "Undo changes" needs; absent (the eval), no turn is held and the button never shows.
 * `changeDiffs`: opens and closes the diffs of "Changed files"; absent, the rows still show and a click does nothing.
 * `now`: clock for record times, in milliseconds since the epoch. `providerSupport`: what is known of each model of
 * each provider, read and taught by every chat request; the host shares it with the commit message. `turnEvents`:
 * told each approval request that opens and each turn that ends `done`, `failed`, or `halted` (see `TurnEvent`), so
 * the host can notify a user who looks elsewhere; one that throws is logged and changes nothing; absent (the eval),
 * nothing is told. `codeMode`: whether a send offers `run_script`, asked once per send (see `CodeModePort`); absent,
 * no send offers it. `taskList`: whether the task list is on (ADR 0010), read once per send, and for the display at
 * construction and by `taskListChanged`; absent or throwing means off.
 */
export type ChatPorts = {
  apiKeys: KeyStore;
  workspaceState: ChoiceStore;
  publish: (state: ChatState) => void;
  mentions: MentionReader;
  store: ConversationStore;
  tools: ToolRunner;
  instructions: InstructionReader;
  skills: SkillReader;
  limits?: LimitsSource;
  settingMode?: () => SettingMode;
  writeSettingMode?: (mode: SettingMode) => Promise<void>;
  deniedCommands?: () => readonly string[];
  returnDraft?: (draft: DraftInsert) => void;
  undo?: UndoHost;
  changeDiffs?: ChangeDiffHost;
  now?: () => number;
  providerSupport: ProviderSupport;
  turnEvents?: (event: TurnEvent) => void;
  codeMode?: CodeModePort;
  taskList?: () => boolean;
};

/**
 * Code Mode for a send: the runtime its scripts run with when the send offers `run_script` (the setting on and its
 * runtime probed, see `CodeModeSwitch`), `undefined` when it does not. The one decision of the send: it gates both the
 * tool list and the runtime, and a turn never asks twice. `signal`: the turn's Stop. Must not reject.
 */
export type CodeModePort = { scriptEnv(signal: AbortSignal): Promise<ScriptEnv | undefined> };

/**
 * What a mode pick did: `written`, the mode changed (the setting written, Plan turned on or off, or both);
 * `unchanged`, it was already the mode; `ignored`, a reply is in flight; `failed`, the setting's write rejected with
 * `cause`, logged, and the mode shown is still the one before (Plan stays on).
 */
export type ModeChange = { kind: "written" | "unchanged" | "ignored" } | { kind: "failed"; cause: string };

/**
 * What "Always run" did: `remembered`, the command runs and later runs go without asking; `failed`, it runs this once
 * but the save rejected with `cause`, logged, so it asks again; `ignored`, the request is not open or may not be always
 * run, and nothing ran.
 */
export type AlwaysRunChange = { kind: "remembered" | "ignored" } | { kind: "failed"; cause: string };

/**
 * What `/compact` did: `ran`, a summary reply ran to its end, whatever that end (done, failed, stopped, halted);
 * `nothingToSummarize`, the conversation is empty or its last entry is already a done summary, and nothing was sent;
 * `ignored`, a turn may not start (no provider or model, a reply in flight, a mode pick being written).
 */
export type CompactOutcome = "ran" | "nothingToSummarize" | "ignored";

/** Malformed calls in a row that halt an agent turn; a call that parses resets the count. */
export const MAX_MALFORMED_IN_A_ROW = 3;

const LAST_CHOICE_KEY = "brokeCode.lastChoice";
/**
 * `true` while Plan is on in this workspace. A key of its own: the provider and model choice is rewritten whole and
 * cleared without a provider, and Plan must survive both.
 */
const PLAN_KEY = "brokeCode.plan";
/**
 * Reasoning effort picked per provider and model, keyed by `effortKey`. A pair on Default has no entry. A key of its
 * own, as Plan: the provider and model choice is rewritten whole.
 */
const REASONING_EFFORTS_KEY = "brokeCode.reasoningEfforts";
/** Id of the conversation shown, reopened at the next window load. */
const CURRENT_CONVERSATION_KEY = "brokeCode.currentConversation";
/** Shortest time between two saves of a streaming reply. */
const SAVE_INTERVAL_MS = 500;

type LastChoice = { provider: string; model?: string };

/** Unambiguous whatever characters the names hold. */
function effortKey(provider: string, model: string): string {
  return JSON.stringify([provider, model]);
}

/**
 * An agent turn as "Undo changes" sees it. `conversation`: the one it was sent in. `changes`: the files its writes
 * changed, with their text before the turn, in memory only. `steps`: the write steps of each file of `changes`, by
 * its real path, tied when the step is recorded to the file its write recorded (`written`: that file, for the call
 * running), never by reading the step's path again; a write recorded without a step (it landed after Stop) has none.
 * `reply`: its last reply, set once it has ended. `ranCommand`: one of its commands ran, the check command included,
 * which no undo reverts. `unchecked`: it recorded a write since the check command last ran; `checks`: the times it
 * ran. `rows`: "Changed files" as last named (see `nameRows`), one per file of `changes` then; `naming`: bumped
 * per naming, so only the latest lands; `named`: the latest naming, which the turn awaits before it ends, so a settled
 * turn shows its rows.
 */
type Turn = {
  conversation: Conversation;
  changes: RecordedChanges;
  steps: Map<string, ToolStep[]>;
  written: string | undefined;
  reply: ChatEntry | undefined;
  ranCommand: boolean;
  unchecked: boolean;
  checks: number;
  rows: ChangedRow[];
  naming: number;
  named: Promise<void>;
};

/** A row of "Changed files" with the real path of its file, the key the held turn knows it by. */
type ChangedRow = ChangedFile & { realPath: string };

type ToolStep = ChatEntry & { role: "tool" };

/**
 * What each call of an agent turn runs with (`runCall`): its turn, the skills of its send, the tools offered, and the
 * turn's step count (`steps`), which a script's calls join; for a send that offered `run_script`, the runtime its
 * scripts run with (`scriptEnv`) and the tools that exist in a script only to refuse, with their refusal (`blocked`:
 * Plan's write tools and `run_command`). `resultBudget`: the result budget at the model's ratio as it is then.
 */
type CallSetup = {
  turn: Turn;
  skills: readonly Skill[];
  tools: readonly ToolSpec[];
  steps: StepCount;
  scriptEnv: ScriptEnv | undefined;
  blocked: Readonly<Record<string, string>>;
  resultBudget: () => number;
};

/**
 * The `run_script` call in flight, owned by its turn: its conversation, `stop`, the signal Stop aborts for the reply
 * that made the call, and the steps of the calls its script completed, in call order (the staged steps). The one source of truth for them while the script runs: projected into
 * `ChatState.scriptSteps` while its conversation is shown, and into each save of that conversation after the reply in
 * flight, then appended to the entries, and cleared, in the one update that ends the script (its step, or Stop).
 * Each staged step is the trace `innerStepTrace` keeps, at most 26,576 characters of values per call: the names its
 * call acted on (its path, its command) up to `NAME_ARGUMENT_CHARS` each, plus `INNER_STEP_CHARS`.
 */
type ScriptRun = { conversation: Conversation; stop: AbortSignal; steps: ToolStep[] };

/**
 * The run of reads in flight, from its second read on, owned by its turn as a `ScriptRun` is: `steps`, the reads
 * completed, projected into `ChatState.readRun` and each save after the reply in flight; `call`, the read running.
 */
type ReadRun = { conversation: Conversation; steps: ToolStep[]; call: ToolCall };

type UserEntry = ChatEntry & { role: "user" };

/**
 * How an agent turn starts. `send`: a new message, its mentions read and its `/<name>` skill loaded now. `continue`: a
 * new user entry whose model text is already set (Continue, "Implement in ... mode"). `retry`: the last user entry,
 * already the last entry, resent with the model text of its first send, so nothing it mentions or loads is read again.
 */
type TurnStart =
  | { kind: "send"; content: string; picked: readonly string[] }
  | { kind: "continue" | "retry"; user: UserEntry };

/**
 * One conversation in memory. `entries` is the array `ChatState.entries` holds while it is shown; a reply keeps
 * the conversation it was sent in, so its saves land in that record even after another one is shown.
 */
type Conversation = {
  id: string;
  createdAt: number;
  /** Provider and model of the last send in this session; a reopened conversation gets them at its next send. */
  provider?: string;
  model?: string;
  entries: ChatEntry[];
  /** Pending throttled save while a reply streams. */
  saveTimer?: ReturnType<typeof setTimeout>;
};

export class ChatController {
  private providers: Provider[] = [];
  private conversation: Conversation;
  private state: ChatState;
  /**
   * In-flight agent turn: its abort handle, the provider it streams from, and `settled`, which resolves once the turn
   * has ended and its last save has been handed to the store. After Stop it waits neither for `streamChat` nor for a
   * tool run to return.
   */
  private reply: { abort: AbortController; provider: Provider; settled: Promise<void> } | undefined;
  /** Bumped per listing request; stale listings dropped. */
  private listingId = 0;
  /** Last id given to a queued message. */
  private queuedId = 0;
  /**
   * Bumped per approval request or question shown, so no two requests share an id; a decision or an answer counts only
   * for the request open.
   */
  private requestId = 0;
  /** The approval request open, mirrored in `ChatState.approval`, and how to settle it. */
  private openApproval:
    | { id: number; request: ApprovalRequest; settle: (decision: Decision) => void; preview?: Preview }
    | undefined;
  /** The question open, mirrored in `ChatState.question`, and how to settle it. Never beside `openApproval`. */
  private openQuestion: { id: number; settle: (answer: QuestionAnswer) => void } | undefined;
  /**
   * Navigation (restore, New chat, open, delete, pruning) runs one operation at a time, in request order, so the
   * conversation shown is always the result of the last request and never one deleted or pruned before it. The
   * operations that change the conversation shown (New chat, open, deleting the one shown) stop the reply in flight
   * at request time and wait for it to settle; the store queue then orders every later read after that reply's last
   * save. Deleting another row and pruning leave the reply running. A request waits behind a slow disk operation
   * already queued.
   */
  private readonly navigation = new SerialQueue();
  /**
   * Model-facing text of each user entry: typed text, or the text of the skill it loads, plus mention blocks, composed
   * once at send time and resent verbatim on later turns, also after a reload: it is saved beside the entry. Kept out
   * of `ChatState`, which is posted to the webview on every streamed delta.
   */
  private readonly modelText = new WeakMap<ChatEntry, string>();
  /**
   * The latest turn of the conversation shown, so a write that lands after Stop is held while no later turn has
   * started; cleared when the conversation shown changes, so a write that lands after that is not.
   */
  private lastTurn: Turn | undefined;
  /**
   * The turn "Undo changes" restores: the latest of the conversation shown that wrote a file, replaced when a later
   * turn writes its first one, dropped when the conversation shown changes or once every file is restored. Memory
   * only: never saved, never published, lost at a window reload.
   */
  private heldTurn: Turn | undefined;
  /** An undo was asked and has not ended: Send does not act, and no other undo starts. */
  private undoing = false;
  /** What the last undo did, until the next send, the next undo, or a change of the conversation shown. */
  private undoOutcome: UndoState["outcome"];
  /** The diffs "Changed files" asked to open, by turn and file, until their file leaves the held turn. */
  private openDiffs: { turn: Turn; realPath: string }[] = [];
  /** Line counts of each recorded write, computed once per write: a `RecordedFile` is a new object at each write. */
  private readonly lineCounts = new WeakMap<RecordedFile, LineCounts>();
  /** The script in flight, if any; at most one, since one turn runs at a time and a script runs alone in its reply. */
  private script: ScriptRun | undefined;
  /** The run of reads in flight, if any; never beside `script`. */
  private readRun: ReadRun | undefined;

  private readonly apiKeys: KeyStore;
  private readonly workspaceState: ChoiceStore;
  private readonly publish: (state: ChatState) => void;
  private readonly mentions: MentionReader;
  private readonly store: ConversationStore;
  private readonly tools: ToolRunner;
  private readonly instructions: InstructionReader;
  private readonly skills: SkillReader;
  private readonly limitsSource: LimitsSource;
  private readonly settingMode: () => SettingMode;
  private readonly writeSettingMode: (mode: SettingMode) => Promise<void>;
  private readonly deniedCommands: () => readonly string[];
  private readonly returnDraft: (draft: DraftInsert) => void;
  private readonly undoHost: UndoHost | undefined;
  private readonly changeDiffs: ChangeDiffHost | undefined;
  private readonly now: () => number;
  private readonly providerSupport: ProviderSupport;
  private readonly turnEvents: ((event: TurnEvent) => void) | undefined;
  private readonly codeMode: CodeModePort | undefined;
  private readonly taskList: () => boolean;
  /** The task list setting as last read, at each send and by `taskListChanged`: the display follows it between turns. */
  private taskListOn: boolean;
  /** What the turn in flight read of the setting, which the display follows until it settles; else `undefined`. */
  private turnTaskListOn: boolean | undefined;
  /**
   * What the last chat request of the conversation shown reported, kept while the next one is in flight. Replaced when
   * a request ends, cleared when the conversation shown or the model is set. Memory only, never saved.
   */
  private reported: ReportedUsage | undefined;
  /** Limits the usage display reads, refreshed at each send and by `limitsChanged`. */
  private limits: TurnLimits;
  /** Plan is on in this workspace: restored from the workspace memento, winning over the setting while on. */
  private plan: boolean;
  /**
   * What the last send composed its prompt from, which the usage display counts for every conversation shown, since
   * the instruction files and skills are the workspace's, not a conversation's; before the first send, the tools
   * without them. The display composes it for the selected provider's protocol (`requestShape`), not the last send's.
   * Its tools always hold `update_tasks`, which `requestShape` drops while the task list is off.
   */
  private promptParts: PromptParts;
  /** The last `requestShape`, kept while what it was composed from holds: the display asks for it at each delta. */
  private shape: (RequestShape & { parts: PromptParts; native: boolean; taskListOn: boolean }) | undefined;
  /** Instruction files the usage display's summary request counts: the last ones a send or `/compact` read. */
  private instructionFiles: readonly InstructionFile[] = [];

  constructor(ports: ChatPorts) {
    this.apiKeys = ports.apiKeys;
    this.workspaceState = ports.workspaceState;
    this.publish = ports.publish;
    this.mentions = ports.mentions;
    this.store = ports.store;
    this.tools = ports.tools;
    this.instructions = ports.instructions;
    this.skills = ports.skills;
    this.limitsSource = ports.limits ?? {
      read: () => parseLimits({ maxToolSteps: undefined, contextSizes: undefined }),
    };
    this.limits = this.limitsSource.read();
    this.settingMode = ports.settingMode ?? (() => "ask");
    this.writeSettingMode =
      ports.writeSettingMode ??
      (async () => {
        throw new Error("no settings writer");
      });
    this.deniedCommands = ports.deniedCommands ?? (() => DEFAULT_DENIED_COMMANDS);
    // [>]: The extension always wires the port; only a controller built without it (tests, the eval) logs the loss.
    this.returnDraft =
      ports.returnDraft ??
      ((draft) => console.error("broke-code: no message box to return unsent text to; it is lost", draft.text));
    this.undoHost = ports.undo;
    this.changeDiffs = ports.changeDiffs;
    this.now = ports.now ?? Date.now;
    this.providerSupport = ports.providerSupport;
    this.turnEvents = ports.turnEvents;
    this.codeMode = ports.codeMode;
    this.taskList = ports.taskList ?? (() => false);
    this.taskListOn = this.readTaskList();
    this.plan = this.workspaceState.get<unknown>(PLAN_KEY) === true;
    // [>]: Instruction files and skills are read only at a send, never just to refresh the display.
    this.promptParts = {
      tools: offeredTools([...this.tools.tools, UPDATE_TASKS_TOOL], []),
      instructions: [],
      skills: [],
      mode: undefined,
    };
    this.conversation = this.freshConversation();
    this.state = {
      providers: [],
      skipped: [],
      skillWarnings: [],
      provider: undefined,
      models: { status: "noProvider" },
      model: undefined,
      reasoningEffort: undefined,
      conversationId: this.conversation.id,
      entries: this.conversation.entries,
      conversations: [],
      listFailed: undefined,
      storageProblem: undefined,
      context: this.contextUsage(undefined, undefined),
      callRunning: false,
      // [>]: The setting is read at `modeChanged`, which the host calls at activation as it applies the providers; the
      // constructor reads no setting.
      mode: "ask",
      settingMode: "ask",
      modePending: false,
      queue: [],
      undo: { reply: undefined, ranCommand: false, running: false, outcome: undefined },
      changedFiles: [],
    };
  }

  get snapshot(): ChatState {
    return this.state;
  }

  /**
   * Window load: list the saved conversations and show the one shown last, if it can still be read; else keep a
   * new one. In-flight replies in it come back stopped (see `parseConversation`). Stops no reply: none exists at
   * activation, and one sent meanwhile keeps its conversation in front.
   */
  restore(): Promise<void> {
    return this.navigate(async () => {
      await this.restoreNow();
      // [>]: A stop between the 51st save and its queued prune would leave 51 files for good.
      await this.prune();
    });
  }

  private async restoreNow(): Promise<void> {
    try {
      const { conversations, unreadable } = await this.store.list();
      const known = new Set(this.state.conversations.map((summary) => summary.id));
      this.setConversations([
        ...this.state.conversations,
        ...conversations.filter((summary) => !known.has(summary.id)),
      ]);
      // [>]: A listing error is about the list: only a listing that succeeds clears it.
      this.state.listFailed = undefined;
      if (unreadable.length > 0) {
        const cause = unreadable.map((file) => `${file.id}: ${file.cause}`).join("\n");
        this.reportList(cause, "could not read saved conversations", unreadable);
      }
    } catch (error) {
      this.reportList(String(error), "could not list saved conversations", error);
    }

    // [>]: `send` is not navigation: a message sent before the read settles keeps its conversation in front.
    const id = this.workspaceState.get<unknown>(CURRENT_CONVERSATION_KEY);
    const untouched = () => this.conversation.entries.length === 0;
    if (isConversationId(id) && untouched()) {
      let record: ConversationRecord | undefined;
      try {
        record = await this.store.load(id);
      } catch (error) {
        // [>]: The new conversation shown takes its place as the one to reopen; it stays in the list if listed.
        this.report({ kind: "openFailed", cause: String(error) }, "could not open the last conversation", error);
      }
      if (record && untouched()) return this.show(this.fromRecord(record));
    }
    this.rememberConversation();
    this.emit();
  }

  /**
   * Apply parsed settings. Keeps current provider when still valid, else remembered one, else first.
   * Reply in flight whose provider was removed or got another base URL -> stopped first, partial text kept.
   */
  setProviders(parsed: ParsedProviders): void {
    const replyProvider = this.reply?.provider;
    if (
      replyProvider &&
      !parsed.providers.some((p) => p.name === replyProvider.name && p.baseUrl === replyProvider.baseUrl)
    ) {
      this.stop();
    }
    const previous = this.currentProvider();
    this.providers = parsed.providers;
    this.state.providers = parsed.providers.map((provider) => provider.name);
    this.state.skipped = parsed.skipped;

    const names = this.state.providers;
    const remembered = this.workspaceState.get<LastChoice>(LAST_CHOICE_KEY)?.provider;
    const keep = [previous?.name, remembered].find((name) => name !== undefined && names.includes(name));
    const next = this.providers.find((provider) => provider.name === (keep ?? names[0]));

    // [>]: A CA file change relists too: the last listing may have failed on the old trust. A reply in flight keeps
    // running, since its connection is already verified.
    if (next?.name === previous?.name && next?.baseUrl === previous?.baseUrl && next?.caFile === previous?.caFile) {
      this.emit();
      return;
    }
    this.state.provider = next?.name;
    this.setModel(undefined);
    void this.loadModels();
  }

  selectProvider(name: string): void {
    if (isReplying(this.state) || name === this.state.provider || !this.state.providers.includes(name)) return;
    this.state.provider = name;
    this.setModel(undefined);
    this.remember();
    void this.loadModels();
  }

  selectModel(model: string): void {
    if (isReplying(this.state) || this.state.models.status !== "loaded" || !this.state.models.models.includes(model))
      return;
    this.setModel(model);
    this.remember();
    this.emit();
  }

  /**
   * Pick the reasoning effort of the selected provider and model (`undefined`: Default), used from the next request,
   * a commit message's and an edit's included. Ignored while a reply is in flight, like a model pick.
   */
  selectReasoningEffort(effort: ReasoningEffort | undefined): void {
    const { provider, model } = this.state;
    if (isReplying(this.state) || provider === undefined || model === undefined) return;
    this.state.reasoningEffort = effort;
    const { [effortKey(provider, model)]: _previous, ...others } = this.rememberedEfforts();
    const efforts = effort === undefined ? others : { ...others, [effortKey(provider, model)]: effort };
    this.workspaceState.update(REASONING_EFFORTS_KEY, efforts).then(undefined, (error: unknown) => {
      // [>]: Losing it only costs a re-pick next session -> log, don't interrupt chat.
      console.error("broke-code: could not remember the reasoning effort", error);
    });
    this.emit();
  }

  /**
   * Set or reset the selected model, with the reasoning effort remembered for it. The reported usage goes with it,
   * even when the model is the same: it belonged to the request before, which a new listing or a provider change
   * makes stale.
   */
  private setModel(model: string | undefined): void {
    this.state.model = model;
    const { provider } = this.state;
    const remembered =
      provider === undefined || model === undefined ? undefined : this.rememberedEfforts()[effortKey(provider, model)];
    this.state.reasoningEffort = isReasoningEffort(remembered) ? remembered : undefined;
    this.reported = undefined;
  }

  /** The stored efforts; anything else under the key (another version's shape, a hand edit) reads as none. */
  private rememberedEfforts(): Record<string, unknown> {
    const stored = this.workspaceState.get<unknown>(REASONING_EFFORTS_KEY);
    return typeof stored === "object" && stored !== null && !Array.isArray(stored)
      ? (stored as Record<string, unknown>)
      : {};
  }

  /**
   * The step limit or context sizes changed in the settings: the usage display reads the new values at once. A turn
   * in flight keeps the limits it started with; the next send reads the new ones.
   */
  limitsChanged(): void {
    this.limits = this.limitsSource.read();
    this.emit();
  }

  /**
   * Read the mode into `ChatState.mode`: Plan while on, else the mode setting, which `ChatState.settingMode`
   * names in every mode. At activation, and whenever the setting changes, here or elsewhere (the settings editor,
   * another window).
   */
  modeChanged(): void {
    this.state.settingMode = this.readSettingMode();
    this.state.mode = this.plan ? "plan" : this.state.settingMode;
    this.emit();
  }

  /**
   * The user picks `mode` in the message box. One pick at a time: ignored while a reply is in flight or an earlier
   * pick's settings write is pending (`ChatState.modePending`, which also locks the composer, so `send` is ignored
   * meanwhile and no turn starts on a mode about to change). Plan writes no setting, so it never pends: it turns
   * Plan on in the workspace memento. Ask, Auto-edit, or Full access writes the setting's user value first, only when it must
   * change, then turns Plan off, only once that write succeeded: a failed write keeps the mode as it was. The mode
   * shown is read back from the setting after the write, whether it succeeded or not, since the settings change event
   * may come before the write settles. Never rejects.
   */
  async setMode(mode: Mode): Promise<ModeChange> {
    if (isReplying(this.state) || this.state.modePending) return { kind: "ignored" };
    if (mode === "plan") {
      const change: ModeChange = { kind: this.plan ? "unchanged" : "written" };
      this.rememberPlan(true);
      this.modeChanged();
      return change;
    }
    const writes = this.readSettingMode() !== mode;
    if (writes) {
      this.state.modePending = true;
      this.emit();
      try {
        await this.writeSettingMode(mode);
      } catch (error) {
        console.error("broke-code: could not write the mode setting", error);
        this.state.modePending = false;
        this.modeChanged();
        return { kind: "failed", cause: String(error) };
      }
      this.state.modePending = false;
    }
    const leavesPlan = this.plan;
    this.rememberPlan(false);
    this.modeChanged();
    return { kind: writes || leavesPlan ? "written" : "unchanged" };
  }

  /**
   * Turn Plan `on` or off, kept in the workspace memento. A failed memento write is logged only, as for the provider
   * and model choice: Plan applies in this session and is lost at the next load.
   */
  private rememberPlan(on: boolean): void {
    if (this.plan === on) return;
    this.plan = on;
    this.workspaceState.update(PLAN_KEY, on ? true : undefined).then(undefined, (error: unknown) => {
      console.error("broke-code: could not remember Plan mode", error);
    });
  }

  /** Key of `provider` changed -> relist its models, since listing may have failed on old key. */
  keyChanged(provider: string): void {
    if (provider === this.state.provider) void this.loadModels();
  }

  async loadModels(): Promise<void> {
    const provider = this.currentProvider();
    const id = ++this.listingId;
    if (!provider) {
      this.state.models = { status: "noProvider" };
      this.emit();
      return;
    }
    this.state.models = { status: "loading" };
    this.emit();

    const listing = await listModels(await this.accessOf(provider));
    if (id !== this.listingId) return;
    if (!listing.ok) {
      this.state.models = { status: "failed", error: listing.error };
      this.setModel(undefined);
      this.emit();
      return;
    }
    this.state.models = { status: "loaded", models: listing.models };
    const remembered = this.workspaceState.get<LastChoice>(LAST_CHOICE_KEY);
    const preferred = [this.state.model, remembered?.provider === provider.name ? remembered.model : undefined];
    this.setModel(
      preferred.find((model) => model !== undefined && listing.models.includes(model)) ?? listing.models[0],
    );
    this.remember();
    this.emit();
  }

  /**
   * Send user message with its mentions read now, and run the agent turn: stream the reply, run the body tool call
   * its answer holds, record the tool step, and request again, until a reply holds no call, a limit halts the turn,
   * the reply fails, or Stop. A turn that wrote a file runs the check command on its final answer (`runCheck`), and a
   * failure sends it on. Limits: the step limit, three malformed calls in a row, and the context budget, checked
   * before each request, the first included: the oldest tool results are left out of a request that would fill the
   * model's context (see `toHistory`), and one that fills it even so is never sent. The
   * turn reads the settings and Plan once, when it starts: in Plan it offers no tool that writes or runs a command, and a call to a tool
   * Plan leaves out gets an `error` step saying so, counted toward the step limit like any step. The webview clears the
   * box before the host answers and its state may lag, so a message that cannot start a turn now is never dropped: while
   * a reply is in flight it goes through `queueMessage` (a turn the queue started after a stale `done`), and otherwise
   * (a mode pick written, no provider or model) it goes back to the box. Blank text is dropped. `picked`:
   * paths chosen in the menu, mentions while their `@<path>` is still in the text. A mention that cannot be read is
   * reported to the model and in the entry; the message still goes. A message starting with `/<name>` of a discovered
   * skill sends that skill's text with the arguments instead of the text as typed (see `loadSkillText`), and the entry
   * records the skill, which opens its folder to the read tools; a `SKILL.md` that cannot be read is reported the same
   * way as a mention. Once the turn has fully settled, and only when it ended `done`, the first queued message is sent
   * the same way (see `sendNextQueued`); the returned promise settles after the turns it drained.
   *
   * `replaces`: sent from the panel's replacing state (Edit), what it showed. The send then first removes the last
   * user entry and every entry after it, in the same synchronous step as the turn start, so the turn's first save,
   * before its request, writes the record without them, and a crash before it keeps the conversation whole. The
   * removal checks what Retry checks (`lastTurnNow`: the conversation and the count are the current ones and the last
   * turn offers Retry); when it fails, nothing is removed and the text goes back to the box. While a reply is in
   * flight the message is queued as an ordinary one, since the replacing state ended when that reply started.
   */
  async send(text: string, picked: readonly string[] = [], replaces?: ShownEntries): Promise<void> {
    const content = text.trim();
    if (!content) return;
    if (isReplying(this.state)) return this.queueMessage(content, picked);
    const giveBack = () => this.giveBack([{ text: content, mentions: [...picked] }]);
    if (!this.mayStartTurn()) return giveBack();
    if (replaces !== undefined) {
      const actions = this.lastTurnNow(replaces);
      if (!actions) return giveBack();
      this.removeFrom(actions.user);
    }
    return this.startTurn({ kind: "send", content, picked });
  }

  /**
   * Retry: remove every entry after the last user entry and run the turn again from it, with the text the model
   * received then (its mentions and skill are not read again; a skill it loaded stays loaded) and the provider, model,
   * mode, limits, instruction files, and skills of now. The removal is saved by the turn's first save, before its
   * request; a crash before it keeps the conversation whole. `shown`: what the panel showed. Ignored unless it is the
   * conversation shown with its current count, a turn may start, and the last turn offers Retry (`lastTurnActions`),
   * so a click on a lagging panel removes nothing. Removed writes and commands are not reverted: the panel asks first.
   */
  retry(shown: ShownEntries): Promise<void> {
    const actions = this.lastTurnNow(shown);
    if (!actions) return Promise.resolve();
    const user = this.conversation.entries[actions.user] as UserEntry;
    this.removeFrom(actions.user + 1);
    return this.startTurn({ kind: "retry", user });
  }

  /**
   * Continue: append a user entry whose text as typed is `label` (the button's, in the display language) and whose
   * model text is `CONTINUE_TEXT`, then run it as a send: a new step budget and the settings of now. `shown`: as for
   * `retry`; also ignored unless the last turn offers Continue (stopped, or halted on the step limit or on malformed
   * calls).
   */
  continueTurn(shown: ShownEntries, label: string): Promise<void> {
    if (!this.lastTurnNow(shown)?.continues) return Promise.resolve();
    return this.startFixedTextTurn(label, CONTINUE_TEXT);
  }

  /**
   * "Implement in ... mode" under a plan's final answer: leave Plan for the mode the setting holds, writing no setting
   * (only the Plan key is cleared, and a failed memento write still leaves Plan for the session), then append a user
   * entry whose text as typed is `label` (the message in the display language) and whose model text is
   * `IMPLEMENT_PLAN_TEXT`, and run it as a send. The plan is in the history already and is not quoted again. `shown`:
   * as for `retry`. Does nothing at all, Plan staying on, unless the entries shown are the conversation's, Plan is on,
   * the conversation ends on its final answer (`hasFinalAnswer`), and a turn may start. Plan stays left when the turn
   * then fails.
   */
  implementPlan(shown: ShownEntries, label: string): Promise<void> {
    const acts =
      this.isShownNow(shown) && this.plan && this.mayStartTurn() && hasFinalAnswer(this.conversation.entries);
    if (!acts) return Promise.resolve();
    this.rememberPlan(false);
    this.modeChanged();
    return this.startFixedTextTurn(label, IMPLEMENT_PLAN_TEXT);
  }

  /**
   * Start a turn on a user entry a button sent: the chat shows `label`, and the model reads `modelText`, a fixed
   * English text, in its place. The caller checks first that the button may act.
   */
  private startFixedTextTurn(label: string, modelText: string): Promise<void> {
    const user: UserEntry = { role: "user", content: label, mentions: [] };
    this.modelText.set(user, modelText);
    return this.startTurn({ kind: "continue", user });
  }

  /**
   * What the last turn offers now, for a request made while the panel showed `shown`. Within the conversation shown,
   * the count is the only check, so a request posted before a Retry that ended on as many entries acts on the turn
   * that Retry ran.
   */
  private lastTurnNow(shown: ShownEntries): LastTurnActions | undefined {
    if (!this.isShownNow(shown) || !this.mayStartTurn()) return undefined;
    return lastTurnActions(this.conversation.entries);
  }

  /** Whether the panel showed the current conversation with its current count: another one with as many is refused. */
  private isShownNow({ conversationId, entries }: ShownEntries): boolean {
    return conversationId === this.conversation.id && entries === this.conversation.entries.length;
  }

  /**
   * Remove the entries from `index` on, for good once the next save runs. The data "Undo changes" holds goes with its
   * turn when that turn's reply is among them, and so does the last undo's outcome; a turn held from before `index`
   * stays held. A write of a removed turn that lands later is not held, since that turn is no longer the latest.
   */
  private removeFrom(index: number): void {
    const entries = this.conversation.entries;
    const removed = (turn: Turn | undefined) => {
      const at = turn?.reply === undefined ? -1 : entries.indexOf(turn.reply);
      return turn !== undefined && (at === -1 || at >= index);
    };
    if (removed(this.heldTurn)) this.heldTurn = undefined;
    if (removed(this.lastTurn)) this.lastTurn = undefined;
    if (this.undoOutcome !== undefined && this.undoOutcome.reply >= index) this.undoOutcome = undefined;
    entries.splice(index);
  }

  /**
   * Run the turn `start` describes, once `mayStartTurn` passed, then, once it has fully settled (`this.reply` cleared,
   * navigation released), never inside `settle`, and only when it ended `done`, send the first queued message.
   */
  private async startTurn(start: TurnStart): Promise<void> {
    const ended = await this.runTurn(start);
    if (ended === "done") await this.sendNextQueued();
  }

  /**
   * Whether a send may start an agent turn now: a provider and a model chosen, no reply in flight, no mode pick
   * being written, since the turn would start on a mode about to change, and no undo running, since the turn would
   * read files about to change. The one check `send`, `/compact`, and the queue share.
   */
  private mayStartTurn(): boolean {
    return (
      this.currentProvider() !== undefined &&
      this.state.model !== undefined &&
      !isReplying(this.state) &&
      !this.state.modePending &&
      !this.undoing
    );
  }

  /**
   * Queue `text` while a reply is in flight, with its `picked` paths, to be sent as if typed when a turn ends `done`.
   * The webview clears the box before the host answers and its state may lag, so a message not queued goes back to the
   * box (`returnDraft`), never dropped: exactly a built-in command (`/new`, `/model`, `/compact`), which the webview runs itself, and
   * a message past `MAX_QUEUED_MESSAGES`. With no reply in flight (it ended before the request arrived), the message is
   * sent at once as `send` would, when a turn may start and nothing is queued; otherwise it goes back to the box, so no
   * message waits paused because of a late request. Blank text is dropped, as `send` drops it.
   */
  async queueMessage(text: string, picked: readonly string[]): Promise<void> {
    const content = text.trim();
    if (!content) return;
    const message = { text: content, mentions: [...picked] };
    if (!isReplying(this.state) && !builtInCommand(content) && this.mayStartTurn() && this.state.queue.length === 0) {
      return this.send(content, picked);
    }
    const queues = isReplying(this.state) && !builtInCommand(content) && this.state.queue.length < MAX_QUEUED_MESSAGES;
    if (!queues) return this.giveBack([message]);
    this.state.queue = [...this.state.queue, { id: ++this.queuedId, ...message }];
    this.emit();
  }

  /** Edit: take queued message `id` out and return its text and picked paths to the box. Ignored when not queued. */
  editQueued(id: number): void {
    const message = this.state.queue.find((queued) => queued.id === id);
    if (!message) return;
    this.removeQueued(id);
    this.giveBack([message]);
  }

  /** Remove queued message `id`. Ignored when no such message is queued. */
  removeQueued(id: number): void {
    if (!this.state.queue.some((message) => message.id === id)) return;
    this.state.queue = this.state.queue.filter((message) => message.id !== id);
    this.emit();
  }

  /**
   * "Send now" on a paused queue: send queued message `id` when it is the first and a turn may start; its turn ending
   * `done` resumes the queue. Ignored otherwise.
   */
  sendQueued(id: number): Promise<void> {
    if (this.state.queue[0]?.id !== id) return Promise.resolve();
    return this.sendNextQueued();
  }

  /**
   * Send the first queued message, as if typed now: its mentions read now, and the provider, model, mode, and limits of
   * now. When a turn may not start (the model gone after a failed listing, a mode pick written), nothing is sent and it
   * stays first. Taken off the queue in the same step as `send` shows it, so it is never in both.
   */
  private sendNextQueued(): Promise<void> {
    const next = this.state.queue[0];
    if (!next || !this.mayStartTurn()) return Promise.resolve();
    this.state.queue = this.state.queue.slice(1);
    return this.send(next.text, next.mentions);
  }

  /**
   * Navigation that changes the conversation shown, when asked: empty the queue and return its texts to the box, in
   * order, one per paragraph. Emptied once, so a second request returns nothing again.
   */
  private returnQueue(): void {
    const messages = this.state.queue;
    if (messages.length === 0) return;
    this.state.queue = [];
    this.emit();
    this.giveBack(messages);
  }

  /** `messages`' texts back in the message box as one `paragraph` draft, their picked paths each once. */
  private giveBack(messages: readonly { text: string; mentions: readonly string[] }[]): void {
    const text = messages.map((message) => message.text).join("\n\n");
    const picked = [...new Set(messages.flatMap((message) => message.mentions))];
    try {
      this.returnDraft({ text, mode: "paragraph", picked });
    } catch (error) {
      console.error("broke-code: could not return unsent text to the message box; it is lost", text, error);
    }
  }

  /** Deactivation: nothing queued is sent or returned, since the panel goes too, and the reply in flight is stopped. */
  dispose(): void {
    this.state.queue = [];
    this.stop();
  }

  /** The agent turn `start` describes, once `mayStartTurn` passed; its last status, `undefined` when it did not start. */
  private async runTurn(start: TurnStart): Promise<ReplyStatus | undefined> {
    const provider = this.currentProvider();
    const model = this.state.model;
    if (!provider || !model) return undefined;
    this.limits = this.limitsSource.read();
    // [!]: Read once: `limitsChanged` during the turn reaches the usage display, never this turn.
    const { maxToolSteps, autoCompact } = this.limits;
    // [!]: Read once too: it gates both the tool and the list the turn's requests end with.
    const taskListOn = this.readTaskList();
    this.taskListOn = taskListOn;
    this.turnTaskListOn = taskListOn;
    // [!]: Plan is read once: the turn's tools and prompt hold until it ends. The auto-approve setting is not read
    // here: each write's request reads it (see `askApproval`).
    const mode: Mode | undefined = this.plan ? "plan" : undefined;
    const contextSize = contextOf(this.limits, model).size;

    const conversation = this.conversation;
    conversation.provider = provider.name;
    conversation.model = model;
    const turn: Turn = {
      conversation,
      changes: new RecordedChanges((file) => {
        turn.written = file.realPath;
        turn.unchecked = true;
        this.holdTurn(turn);
        if (this.heldTurn === turn) turn.named = this.nameRows(turn);
      }),
      steps: new Map(),
      written: undefined,
      reply: undefined,
      ranCommand: false,
      unchecked: false,
      checks: 0,
      rows: [],
      naming: 0,
      named: Promise.resolve(),
    };
    this.lastTurn = turn;
    this.undoOutcome = undefined;
    const user: UserEntry = start.kind === "send" ? { role: "user", content: start.content, mentions: [] } : start.user;
    const first = waitingReply();
    // [>]: Published before the reads, so the panel shows a reply in flight (Stop, composer locked) while they run;
    // published again once the mentions are known. A retried entry is already the last one.
    if (start.kind !== "retry") conversation.entries.push(user);
    conversation.entries.push(first);
    const ended = await this.runReply(provider, conversation, first, "the agent turn", async (run) => {
      const { signal, settle } = run;
      // [>]: The message is on disk before the request goes, so a crash keeps it. A failed save is shown and the
      // reply still goes. Stop ends the wait at once, even if a read, the key lookup, or the save never settles.
      const prepared = await unlessAborted(
        Promise.all([
          start.kind === "send" ? this.readMentions(start.content, start.picked, signal) : undefined,
          this.accessOf(provider),
          this.readInstructions(),
          this.readSkills(),
          this.save(conversation),
          this.readScriptEnv(signal),
        ]),
        signal,
      );
      if (!prepared) return settle("stopped");
      const [mentions, access, instructions, discovery, , scriptEnv] = prepared;
      this.state.skillWarnings = discovery.warnings;
      if (start.kind === "send" && mentions) {
        // [>]: A `/<name>` that names no discovered skill (`/new` included) goes as typed. The token is never a
        // mention, since a mention starts with `@`, so the mentions read above are the arguments'.
        const slash = findSlashSkill(start.content, discovery.skills);
        const loaded = slash ? await unlessAborted(loadSkillText(slash.skill, slash.args), signal) : undefined;
        if (slash && !loaded) return settle("stopped");
        user.mentions = mentions.map(toResult);
        if (slash && loaded) {
          user.skill = { name: slash.skill.name, status: loaded.status === "ok" ? "loaded" : "failed" };
        }
        this.modelText.set(user, composeUserMessage(loaded?.text ?? start.content, mentions));
        if (mentions.length > 0 || slash) {
          this.emit();
          const saved = await unlessAborted(
            this.save(conversation).then(() => true),
            signal,
          );
          if (!saved) return settle("stopped");
        }
      }

      // [!]: The one Code Mode decision of the send: without it, the tools and the prompt are those before Code Mode.
      const available = offeredTools(
        [...this.tools.tools, UPDATE_TASKS_TOOL, ...(scriptEnv ? [RUN_SCRIPT_TOOL] : [])],
        discovery.skills,
        mode,
      );
      // [!]: Read once per send, like the tools: a native provider's requests carry them as `tools` (ADR 0009).
      const native = provider.nativeToolCalls === true;
      this.promptParts = { tools: available, instructions, skills: discovery.skills, mode };
      const { tools, system, definitions } = this.requestShape(native, taskListOn);
      const steps = new StepCount(maxToolSteps);
      const setup: CallSetup = {
        turn,
        skills: discovery.skills,
        tools,
        steps,
        scriptEnv,
        blocked: this.scriptBlocked(mode),
        // [>]: Read at each call: the reply that made the call may have taught a lower ratio.
        resultBudget: () => resultBudget(contextSize, this.providerSupport.ratio(provider, model)),
      };
      this.instructionFiles = instructions;
      // [>]: The display counts the instruction files and skills now, not at the first reply delta.
      this.emit();
      let malformedInARow = 0;
      let failureLoop = new FailureLoopTracker();
      /** The replies whose results hold the last repeated-error note and the last repeated-read one. */
      let errorNoteIn: ChatEntry | undefined;
      let readNoteIn: ChatEntry | undefined;
      /**
       * Judge the step just completed, adding the repeated-error or repeated-read note when due: why the turn halts on
       * it, if it does. `skipped`: the failure-loop detector leaves the step out.
       */
      const haltAfter = (step: ToolStep, skipped = false): HaltReason | undefined => {
        const loopAction = skipped ? "none" : failureLoop.record(step);
        if ((loopAction === "nudge" || loopAction === "nudgeRead") && !steps.reached) {
          const note = loopAction === "nudge" ? REPEATED_ERROR_NUDGE : REPEATED_READ_NUDGE;
          step.text = step.text === "" ? note : `${step.text}\n\n${note}`;
          if (loopAction === "nudge") errorNoteIn = run.reply;
          else readNoteIn = run.reply;
        }
        if (malformedInARow >= MAX_MALFORMED_IN_A_ROW) return "malformedCalls";
        // [>]: Never in the reply that got the note: its reads were all written before the model could see it.
        if (loopAction === "halt" && errorNoteIn !== run.reply) return "repeatedErrors";
        if (loopAction === "haltRead" && readNoteIn !== run.reply) return "repeatedReads";
        // [>]: A script whose calls took the last steps halts here, after its own step, as a direct call would.
        return steps.reached ? "stepLimit" : undefined;
      };
      /** This request was already compacted: at most one automatic summary per request. */
      let compacted = false;
      for (;;) {
        // [!]: Read at each request, never once per turn: a reply that taught a lower ratio sizes the next request.
        const ratio = this.providerSupport.ratio(provider, model);
        const taskList = taskListOn ? sentTaskList(conversation.entries) : undefined;
        const budget = { system, contextSize, ratio, tools: definitions, taskList };
        const { messages } = this.requestMessages(conversation, budget);
        // [>]: Never a provider error: no request goes. The reply that would have carried it ends halted.
        if (fillsContext(estimateTokens(messages, ratio, definitions), contextSize)) {
          if (!autoCompact || compacted) return settle("halted", "contextFull");
          const summary = this.summaryMessages(conversation.entries, instructions);
          if (fillsContext(estimateTokens(summary, ratio), contextSize)) return settle("halted", "contextFull");
          // [>]: The summary takes the place of the reply still waiting, which comes back after it once it ends done:
          // the turn stays in flight across it, and a failed or stopped summary ends the turn as its last entry.
          conversation.entries.pop();
          const summaryEntry: ChatEntry & { role: "assistant" } = { ...waitingReply(), summary: true };
          run.reply = summaryEntry;
          conversation.entries.push(run.reply);
          this.emit();
          const ended = await this.stream(access, model, summary, undefined, conversation, run.reply, signal);
          if (!ended) return settle("stopped");
          if (ended.status === "failed") run.reply.error = ended.error;
          if (ended.status !== "done") return settle(ended.status);
          // [>]: The summary and the next reply land in one update, so a summary that ended done is never the last
          // entry: that reply following it is what marks it automatic (`isAutomaticSummary`).
          run.reply.status = "done";
          run.reply = waitingReply();
          conversation.entries.push(run.reply);
          if (summaryEntry.content.trim() === "") return settle("halted", "contextFull");
          this.emit();
          void this.save(conversation);
          compacted = true;
          failureLoop.forgetReads();
          continue;
        }
        compacted = false;
        const streamed: StreamedTools = native ? { native: definitions! } : { body: tools };
        const outcome = await this.stream(access, model, messages, streamed, conversation, run.reply, signal);
        if (!outcome) return settle("stopped");
        if (outcome.status === "failed") run.reply.error = outcome.error;
        if (outcome.status !== "done") return settle(outcome.status);

        // [!]: The parser reads the answer only, never the reasoning. A native reply's calls are never in its answer.
        let parsed: ReplyReading;
        if (native) {
          // [>]: One call per reply: the others are dropped here, before the record, the chat, or the history.
          const call = outcome.toolCall;
          if (call) run.reply.toolCall = call;
          parsed = readNativeReply(run.reply.content, call, outcome.truncated === true, tools, mode);
        } else {
          parsed = readBodyReply(run.reply.content, tools, mode);
        }
        const check = parsed.kind === "none" ? this.checkDue(turn) : undefined;
        if (parsed.kind === "none" && check === undefined) return settle("done");
        // [!]: Taken before the call runs, so a script's calls count after the script's own step, against what is
        // left. Never refused here: the turn halts below as soon as the count reaches its limit.
        steps.take();
        const answer = run.reply.content;
        let step: ChatEntry & { role: "tool" };
        /** The user rejected this call, or one its script made. */
        let rejected = false;
        if (parsed.kind === "none") {
          const checked = await this.runCheck(check!, turn, setup.resultBudget(), signal);
          if (!checked) return settle("stopped");
          // [>]: A check that never ran (denied, no folder) is the user's to settle: the model could change nothing.
          if (checked.status === "ok" || checked.approval === undefined) {
            conversation.entries.push(checked);
            return settle("done");
          }
          step = { ...checked, text: `${checked.text}\n\n${checkRequest(turn.checks)}` };
          malformedInARow = 0;
        } else if (parsed.kind === "call") {
          const { name, args, start, end } = parsed;
          // [!]: What follows the call never reaches the chat or the history: a model that goes on writes calls that
          // never run and results it invented, which it would then read back as true. The other reads of a run come
          // back one by one, each with its step (`runFollowingReads`).
          run.reply.content = answer.slice(0, end);
          // [>]: The reply stays `streaming` while its call runs, so the turn reads as in flight and a crash meanwhile
          // brings it back stopped.
          run.reply.call = { name, args, start, end };
          // [>]: A native call with no text streamed none of its own: the reply is in flight from here on all the same.
          run.reply.status = "streaming";
          // [>]: A tool that asks runs only once its approval is accepted (`askApproval`), never as its call shows. A
          // script runs at once; each call it makes that asks waits on its own approval.
          this.state.callRunning = !tools.find((tool) => tool.name === name)?.asks;
          const script: ScriptRun | undefined =
            name === RUN_SCRIPT_TOOL.name && scriptEnv ? { conversation, stop: signal, steps: [] } : undefined;
          this.script = script;
          this.emit();
          void this.save(conversation);
          const ran = await this.runCall({ name, args }, setup, signal, { script });
          // [!]: Set here, in the update that lands the step, never in `runCall`: a save that settles in between would
          // otherwise publish the call as shown but not running.
          this.state.callRunning = false;
          if (script) {
            // [>]: The calls the script completed, writes included, land in this update, before the script's own step,
            // or, on Stop, with the stopped reply and no step of the script's own.
            conversation.entries.push(...script.steps);
            this.script = undefined;
          }
          if (!ran) return settle("stopped");
          step = ran.step;
          rejected = [step, ...(script?.steps ?? [])].some((made) => made.approval === "rejected");
          malformedInARow = 0;
        } else if (parsed.kind === "blocked") {
          const { name } = parsed;
          // [>]: An ordinary tool step, like a rejection: it counts toward the step limit and resets the malformed
          // count. Nothing is planned and no approval opens. What follows the block is dropped, as after a call.
          run.reply.content = run.reply.content.slice(0, parsed.end);
          step = { role: "tool", name, args: {}, status: "error", text: `${name} is not available in Plan mode.` };
          malformedInARow = 0;
        } else {
          // [!]: A result the model invented never reaches the chat or the history, or the model would read it back
          // as true on the next request.
          if (parsed.forged) run.reply.content = run.reply.content.slice(0, parsed.start);
          else if (parsed.end > parsed.start) run.reply.malformedCall = { start: parsed.start, end: parsed.end };
          step = { role: "tool", name: parsed.name, args: {}, status: "malformed", text: parsed.message };
          malformedInARow += 1;
        }
        const completed = [step];
        // [!]: A rejection is the user's decision, not a failure of the call: it is never recorded, and the count starts
        // again. A command the denied list refuses has no approval, so it still counts.
        if (rejected) failureLoop = new FailureLoopTracker();
        let halt = haltAfter(step, rejected);
        if (parsed.kind === "call" && parsed.following.length > 0 && halt === undefined) {
          const fits = (reads: readonly ToolStep[]) => {
            // [!]: The ratio as it is now, which this reply's usage may have lowered, as the next request will read it.
            const ratio = this.providerSupport.ratio(provider, model);
            const entries = [...conversation.entries, ...reads];
            const { messages } = this.requestMessages({ ...conversation, entries }, { ...budget, ratio });
            return !fillsContext(estimateTokens(messages, ratio, definitions), contextSize);
          };
          const ended = await this.runFollowingReads(parsed.following, {
            answer,
            reply: run.reply,
            completed,
            setup,
            signal,
            fits,
            haltAfter,
          });
          if (ended === "stopped") {
            conversation.entries.push(...completed);
            return settle("stopped");
          }
          halt = ended;
        }
        conversation.entries.push(...completed);
        if (halt !== undefined) return settle("halted", halt);
        // [>]: The steps and the next reply land in one update, so the turn never reads as ended between them.
        run.reply.status = "done";
        run.reply = waitingReply();
        conversation.entries.push(run.reply);
        this.emit();
        void this.save(conversation);
      }
    });
    await turn.named;
    turn.reply = ended.reply;
    if (this.heldTurn === turn) this.emit();
    return ended.status;
  }

  /**
   * `turn` recorded a write: hold it, in place of the turn held so far, while it is the latest turn of the conversation
   * shown, which a write that lands after Stop may still be. Nothing is held without the undo's host port.
   */
  private holdTurn(turn: Turn): void {
    if (this.undoHost === undefined || this.lastTurn !== turn || this.heldTurn === turn) return;
    this.heldTurn = turn;
    this.emit();
  }

  /** `ChatState.undo`, derived: the button's reply only while a held turn has files left and no reply is in flight. */
  private undoState(): UndoState {
    const held = this.heldTurn;
    const index = held?.reply === undefined ? -1 : this.conversation.entries.indexOf(held.reply);
    const shows = held !== undefined && index !== -1 && held.changes.files.length > 0 && !isReplying(this.state);
    return {
      reply: shows ? index : undefined,
      ranCommand: shows && held.ranCommand,
      running: this.undoing,
      outcome: this.undoOutcome,
    };
  }

  /**
   * Name `turn`'s files for "Changed files", as the file index writes them (relative to the workspace folder that holds
   * each as it resolves now, else as the model wrote it), with their line counts, then publish them while the turn is
   * held. Run at each recorded write of the held turn: naming needs the real roots, which are async, so the rows
   * cannot be derived at each emit. A naming overtaken by a later one is dropped. Never rejects.
   */
  private async nameRows(turn: Turn): Promise<void> {
    const naming = ++turn.naming;
    let realRoots: WorkspaceRoot[] = [];
    try {
      realRoots = this.undoHost ? await realWorkspaceRoots(this.undoHost.roots()) : [];
    } catch (error) {
      // [>]: The rows still show, named as the model wrote them; the undo reports a broken host on its own.
      console.error("broke-code: could not resolve the workspace folders to name the changed files", error);
    }
    if (naming !== turn.naming) return;
    turn.rows = turn.changes.files.map((file) => ({
      path: workspacePath(realRoots, file.realPath) ?? file.path,
      realPath: file.realPath,
      kind: file.original === undefined ? "created" : "edited",
      ...this.countLines(file),
    }));
    if (this.heldTurn === turn) this.emit();
  }

  /** `file`'s line counts since before the turn, computed at the first call for this write and kept. */
  private countLines(file: RecordedFile): LineCounts {
    let counts = this.lineCounts.get(file);
    if (counts === undefined) {
      counts = lineDiffCount(file.original, file.written);
      this.lineCounts.set(file, counts);
    }
    return counts;
  }

  /**
   * "Changed files" now: the held turn's rows while "Undo changes" shows, less the files that left the held turn since
   * they were named (an undo put them back).
   */
  private changedRows(): ChangedRow[] {
    const held = this.heldTurn;
    if (held === undefined || this.state.undo.reply === undefined) return [];
    return held.rows.filter((row) => held.changes.has(row.realPath));
  }

  /**
   * A row of "Changed files": open the diff of the first row shown under `path`, through the `changeDiffs` port, with
   * its file's text before the turn. Ignored when no row shown has that path, or without the port. Settles once the
   * port has; never rejects.
   */
  async openChangeDiff(path: string): Promise<void> {
    const held = this.heldTurn;
    const host = this.changeDiffs;
    const row = this.changedRows().find((shown) => shown.path === path);
    const file = row && held?.changes.files.find((recorded) => recorded.realPath === row.realPath);
    if (!held || !host || !row || !file) return;
    if (!this.openDiffs.some((open) => open.turn === held && open.realPath === file.realPath)) {
      this.openDiffs.push({ turn: held, realPath: file.realPath });
    }
    try {
      await host.open({ path: row.path, realPath: file.realPath, original: file.original });
    } catch (error) {
      console.error("broke-code: could not open the diff of a changed file", error);
    }
  }

  /**
   * Close the diffs whose file left the held turn: put back by an undo, or its turn no longer held (a later turn's first
   * write, Retry or Edit removing it, New chat, open, delete). Run at each emit, the one place every such change passes.
   */
  private closeGoneDiffs(): void {
    const held = this.heldTurn;
    const stays = (open: { turn: Turn; realPath: string }) => open.turn === held && held.changes.has(open.realPath);
    const gone = this.openDiffs.filter((open) => !stays(open));
    if (gone.length === 0) return;
    this.openDiffs = this.openDiffs.filter(stays);
    try {
      this.changeDiffs?.close(gone.map((open) => open.realPath));
    } catch (error) {
      console.error("broke-code: could not close the diffs of changed files", error);
    }
  }

  /**
   * "Undo changes": restore each file of the held turn (see `RecordedChanges.restore`), with the editor's unsaved check,
   * and show what happened to each in `ChatState.undo.outcome`. Restored and removed files leave the held turn; skipped
   * ones stay for the next undo, and the button goes once none is left. Ignored while a reply is in flight, while an
   * undo runs, and when the button does not show. Runs in the navigation queue, so New chat, open, and delete asked
   * meanwhile wait for it; Send does not act until it ends (`mayStartTurn`). Settles once it has ended.
   */
  undoChanges(): Promise<void> {
    const held = this.heldTurn;
    const host = this.undoHost;
    if (!held || !host || this.undoing || this.undoState().reply === undefined) return Promise.resolve();
    this.undoing = true;
    this.undoOutcome = undefined;
    this.emit();
    return this.navigate(async () => {
      try {
        // [>]: A navigation asked before the undo has changed the conversation shown, which dropped the turn.
        if (this.heldTurn !== held || held.reply === undefined) return;
        const before = held.changes.files;
        let outcome: NonNullable<UndoState["outcome"]>;
        const reply = this.conversation.entries.indexOf(held.reply);
        try {
          const roots = host.roots();
          const outcomes = await held.changes.restore(roots, {
            hasUnsavedChanges: (target) => host.hasUnsavedChanges(target),
          });
          outcome = { reply, files: await undoneFiles(roots, outcomes) };
        } catch (error) {
          // [>]: The restore and the port never reject by contract; a bug here is shown, never silent, and the files
          // not restored stay held for a retry. Those restored before it left the set (see `undoneSince`).
          console.error("broke-code: the undo failed unexpectedly", error instanceof Error ? error.stack : error);
          const message = error instanceof Error ? error.message : String(error);
          outcome = { reply, files: undoneSince(before, held.changes), error: message };
        }
        // [!]: The mark follows the restore: it tells the model a change is gone, so it is never saved before the
        // file is back. A crash between the two leaves the steps unmarked; marking again is harmless.
        if (this.markUndone(held, before)) await this.save(held.conversation);
        if (this.heldTurn !== held) return;
        this.undoOutcome = outcome;
        if (held.changes.files.length === 0) this.heldTurn = undefined;
      } finally {
        this.undoing = false;
        this.emit();
      }
    }, false);
  }

  /**
   * Mark undone every write step of `held` whose file was in `before` and has since left its set, restored or removed;
   * a skipped file stays in the set, and its steps unmarked. Returns whether a step was marked.
   */
  private markUndone(held: Turn, before: RecordedFile[]): boolean {
    let marked = false;
    for (const { realPath } of before) {
      if (held.changes.has(realPath)) continue;
      for (const step of held.steps.get(realPath) ?? []) {
        step.undone = true;
        marked = true;
      }
      held.steps.delete(realPath);
    }
    return marked;
  }

  /**
   * Stream one reply of a turn into `reply`. `undefined` once `signal` aborts: Stop ends the reply at once, even if a
   * step inside `streamChat` never settles (a CA file read on a FIFO), and late deltas and the late outcome are
   * dropped, so navigation never waits on work that cannot be aborted. A reply whose answer holds a complete call, or
   * run of reads, followed by a tool result the model wrote itself or by a call that will not run (`replyCut`) ends
   * `done` there: its request is cancelled and later deltas are dropped, so a model forging results or repeating calls costs no more time.
   */
  private async stream(
    access: ProviderAccess,
    model: string,
    messages: ChatMessage[],
    tools: StreamedTools | undefined,
    conversation: Conversation,
    reply: ChatEntry & { role: "assistant" },
    signal: AbortSignal,
  ) {
    const cut = new AbortController();
    const ratioBefore = this.selectedRatio();
    let scanned = 0;
    let rateLimit: ChatState["rateLimit"];
    const delta = (field: "content" | "reasoning") => (text: string) => {
      if (signal.aborted || cut.signal.aborted) return;
      if (this.state.rateLimit === rateLimit) this.state.rateLimit = undefined;
      reply[field] += text;
      reply.status = "streaming";
      if (field === "content" && reply.reasoning === "") {
        // [>]: Reasoning streamed as content moves to the reasoning once its bare `</think>` arrives; the answer then
        // starts over, so the cut scan does too.
        const late = lateReasoning(reply.content);
        if (late) {
          reply.reasoning = late.reasoning;
          reply.content = late.answer;
          scanned = 0;
        }
      }
      if (field === "content" && tools && "body" in tools) {
        const found = replyCut(reply.content, tools.body, scanned);
        scanned = found.scanned;
        if (found.cut !== undefined) {
          reply.content = reply.content.slice(0, found.cut);
          cut.abort();
        }
      }
      this.emit();
      this.saveSoon(conversation);
    };
    const outcome = await unlessAborted(
      streamChat(access, {
        model,
        messages,
        reasoningEffort: this.state.reasoningEffort,
        ...(tools && "native" in tools ? { tools: tools.native } : {}),
        signal: AbortSignal.any([signal, cut.signal]),
        support: this.providerSupport,
        onContent: delta("content"),
        onReasoning: delta("reasoning"),
        onRateLimited: (retryAt) => {
          if (signal.aborted) return;
          rateLimit = { provider: access.provider.name, retryAt };
          this.state.rateLimit = rateLimit;
          this.emit();
        },
      }),
      signal,
    ).finally(() => {
      // [>]: Never outlives its request; the reply's end emits. Another reply's wait, set since, stays.
      if (this.state.rateLimit === rateLimit) this.state.rateLimit = undefined;
    });
    // [>]: A request ended: its counts, or none. A reply stopped by navigation belongs to a conversation no longer shown.
    if (conversation === this.conversation) this.reported = outcome?.status === "done" ? outcome.usage : undefined;
    // [>]: `streamChat` taught the ratio from the reply's usage: the header's estimate moves now, with the same entries,
    // not at the next one.
    if (this.selectedRatio() < ratioBefore) this.emit();
    if (outcome && cut.signal.aborted) return { status: "done" as const };
    return outcome;
  }

  /**
   * `/compact`: one request asking the model for a summary of the conversation shown, streamed into an assistant entry
   * marked `summary`, a reply like any other for Stop, saving, navigation, and "a reply is in flight". The request
   * holds the summary system prompt (`composeSummaryPrompt`, the instruction files read now) and `summaryHistory`;
   * over the context threshold even so, nothing is sent and the entry ends `halted` (`contextFull`). The answer is
   * never parsed for a call. Once it ends `done` with text, the history sent starts at it (`historyStart`). As after a
   * send, a summary that ends `done` then sends the first queued message.
   */
  async compact(): Promise<CompactOutcome> {
    const entries = this.conversation.entries;
    const last = entries.at(-1);
    if (!this.mayStartTurn()) return "ignored";
    const summarized =
      last?.role === "assistant" && last.summary === true && historyStart(entries) === entries.length - 1;
    if (last === undefined || summarized) return "nothingToSummarize";
    const ended = await this.runSummary();
    if (ended === "done") await this.sendNextQueued();
    return "ran";
  }

  /** The summary reply of `compact`, once `mayStartTurn` passed; its status, `undefined` when it did not start. */
  private async runSummary(): Promise<ReplyStatus | undefined> {
    const provider = this.currentProvider();
    const model = this.state.model;
    if (!provider || !model) return undefined;
    this.limits = this.limitsSource.read();
    const contextSize = contextOf(this.limits, model).size;
    const conversation = this.conversation;
    conversation.provider = provider.name;
    conversation.model = model;
    // [>]: The history is taken before the reply joins the entries; a summary entry not yet done is never sent anyway.
    const entries = [...conversation.entries];
    const reply: ChatEntry & { role: "assistant" } = { ...waitingReply(), summary: true };
    conversation.entries.push(reply);
    const ended = await this.runReply(provider, conversation, reply, "the summary", async ({ signal, settle }) => {
      const prepared = await unlessAborted(
        Promise.all([this.accessOf(provider), this.readInstructions(), this.save(conversation)]),
        signal,
      );
      if (!prepared) return settle("stopped");
      const [access, instructions] = prepared;
      this.instructionFiles = instructions;
      const messages = this.summaryMessages(entries, instructions);
      const ratio = this.providerSupport.ratio(provider, model);
      if (fillsContext(estimateTokens(messages, ratio), contextSize)) return settle("halted", "contextFull");
      // [!]: No tools: the answer is never parsed for a call, so a call-shaped block in it runs nothing.
      const outcome = await this.stream(access, model, messages, undefined, conversation, reply, signal);
      if (!outcome) return settle("stopped");
      if (outcome.status === "failed") reply.error = outcome.error;
      return settle(outcome.status);
    });
    return ended.status;
  }

  /**
   * The lifecycle of a reply in flight, an agent turn's or a summary's: `reply`, already among the conversation's
   * entries, becomes the reply in flight (Stop, navigation, and a provider change abort its signal) and is published,
   * then `body` runs with its `ReplyRun`. An unexpected throw inside `body` (a bug, never the provider's failure) ends
   * the reply `failed` with an `internal` error, logged with its stack under `what`, so the composer never stays
   * locked on a reply that will not end. Whatever ended `body`, the reply in flight is then released and navigation
   * waiting for it goes on, and the end is told to the events port (`reportEnd`).
   */
  private async runReply(
    provider: Provider,
    conversation: Conversation,
    reply: ChatEntry & { role: "assistant" },
    what: string,
    body: (run: ReplyRun) => Promise<ReplyStatus>,
  ): Promise<{ status: ReplyStatus; reply: ChatEntry }> {
    const abort = new AbortController();
    let markSettled: () => void = () => {};
    const settled = new Promise<void>((resolve) => {
      markSettled = resolve;
    });
    this.reply = { abort, provider, settled };
    const run: ReplyRun = {
      reply,
      signal: abort.signal,
      settle: (status, haltReason) => {
        run.reply.status = status;
        this.state.callRunning = false;
        this.turnTaskListOn = undefined;
        if (haltReason !== undefined) run.reply.haltReason = haltReason;
        this.emit();
        void this.save(conversation);
        return status;
      },
    };
    this.emit();
    let status: ReplyStatus;
    try {
      status = await body(run);
    } catch (error) {
      console.error(`broke-code: ${what} failed unexpectedly`, error instanceof Error ? error.stack : error);
      run.reply.error = { kind: "internal", message: error instanceof Error ? error.message : String(error) };
      status = run.settle("failed");
    } finally {
      if (this.reply?.abort === abort) this.reply = undefined;
      markSettled();
    }
    this.reportEnd(run.reply, conversation.entries);
    return { status, reply: run.reply };
  }

  /**
   * Tell the events port how the turn whose last reply is `reply` ended, once that reply is settled and published. A
   * turn that ends `stopped` tells nothing, whatever stopped it. `entries`: the conversation's, whose last check says
   * whether a turn that ended `done` left the check command failing; a `/compact` checks nothing.
   */
  private reportEnd(reply: ChatEntry & { role: "assistant" }, entries: readonly ChatEntry[]): void {
    const end = turnEnd(reply);
    if (!end) return;
    const check = reply.summary ? undefined : lastCheck(entries, entries.length - 1);
    if (end.status === "done" && check?.status === "error") end.checkFailed = true;
    this.reportEvent({
      kind: "turnEnded",
      ...end,
      summary: reply.summary === true,
      empty: reply.content.trim() === "",
    });
  }

  /**
   * Hand `event` to the events port, if any. A port that throws is logged and otherwise ignored: a notification that
   * cannot show must never end or change a turn.
   */
  private reportEvent(event: TurnEvent): void {
    try {
      this.turnEvents?.(event);
    } catch (error) {
      console.error("broke-code: could not report a turn event", event.kind, error);
    }
  }

  /**
   * The summary request for `entries`, `/compact`'s and the automatic one's: the summary system prompt with the
   * `instructions`, then `summaryHistory`. The caller checks its size.
   */
  private summaryMessages(entries: readonly ChatEntry[], instructions: readonly InstructionFile[]): ChatMessage[] {
    const history = summaryHistory(entries, (entry) => this.modelText.get(entry) ?? entry.content);
    return [{ role: "system", content: composeSummaryPrompt(instructions) }, ...history.messages];
  }

  /**
   * Run one call of `setup`'s turn under `signal` and build its step, the one place a call is run and recorded, for a
   * reply's call and for each call a script makes alike: a fresh approval and line count, the run, then the step, tied
   * to the file its write recorded so "Undo changes" marks it (`Turn.steps`). Returns the step and the tool's result,
   * whose `forScript` a script's call reads. `undefined` when `signal` aborted first: the step is dropped, as Stop drops
   * a call in flight. A script's call (`inner`) returns only once its tool has settled, with its step whatever aborted
   * it, and `runInnerCall` decides whether it is kept. `script`: the
   * reply's `run_script` call, whose script's calls run through `runInnerCall` and land in `script.steps`. `inner`: a
   * call a script made, its step marked `fromScript` and bounded to its trace (`innerStepTrace`) as it is built, so
   * the step "Undo changes" marks is the one staged; the result returned stays whole, for the script.
   */
  private async runCall(
    call: ToolCall,
    setup: CallSetup,
    signal: AbortSignal,
    { script, inner = false }: { script?: ScriptRun; inner?: boolean },
  ): Promise<{ step: ToolStep; result: ToolResult } | undefined> {
    const { turn } = setup;
    const entries = turn.conversation.entries;
    let approval: StepApproval | undefined;
    let lines: LineCounts | undefined;
    const scriptCalls =
      script && setup.scriptEnv
        ? {
            scriptEnv: setup.scriptEnv,
            innerCalls: {
              tools: setup.tools,
              blocked: setup.blocked,
              steps: setup.steps,
              run: (innerCall: ToolCall, innerSignal: AbortSignal) =>
                this.runInnerCall(innerCall, setup, innerSignal, script),
            },
          }
        : {};
    const context: ToolContext = {
      signal,
      requestApproval: async (request) => {
        const answer = await this.askApproval(request, signal);
        approval = answer.approval ?? approval;
        if (answer.decision.kind === "accept") lines = request.lines ?? lines;
        // [>]: Once Run is clicked the command runs, whether its step is recorded or dropped by Stop.
        if (request.kind === "command" && answer.decision.kind === "accept") turn.ranCommand = true;
        return answer.decision;
      },
      requestAnswer: (request) => this.askQuestion(request, signal),
      skills: setup.skills,
      skillRoots: loadedSkillRoots(entries, setup.skills),
      sentSkillRoots: loadedSkillRoots(sentEntries(entries), setup.skills),
      changes: turn.changes,
      ...scriptCalls,
      ...(inner ? { fromScript: true as const } : { resultBudget: setup.resultBudget() }),
    };
    turn.written = undefined;
    const running = this.runTool(call, context);
    // [!]: A script's call is awaited to its end even once `signal` aborts (the script ended, or Stop): the abort
    // cancels its approval or its command, and a write already handed to the applier lands before the script's step
    // settles, so the turn's next call never runs beside it nor reads the file before it. Stop stays immediate: the
    // reply's own call, the script's included, is never awaited past it.
    const result = inner ? await running : await unlessAborted(running, signal);
    // [!]: Read and cleared at once: a script's calls run while its own call is in flight, and the script's step must
    // never be tied to the file of the last write it made.
    const written = turn.written;
    turn.written = undefined;
    if (!result) return undefined;
    const built: ToolStep = {
      role: "tool",
      name: call.name,
      args: call.args,
      status: result.status,
      text: result.text,
      ...(approval ? { approval } : {}),
      // [>]: Only a write that went through: a refused or failed one changed nothing.
      ...(lines && result.status === "ok" ? { lines: { ...lines } } : {}),
      ...(inner ? { fromScript: true as const } : {}),
    };
    // [!]: The model never reads an inner step, so the context budget never bounds it: the trace does.
    const step = inner ? innerStepTrace(built) : built;
    if (written !== undefined) turn.steps.set(written, [...(turn.steps.get(written) ?? []), step]);
    return { step, result };
  }

  /**
   * Run the `reads` that follow the first call of a reply (`followingReads`), in order, each its own step added to
   * `completed`, which holds the first call's: shown (`ChatState.readRun`) and saved as each completes, while `reply`
   * stays the last entry. `reply` takes back its `answer` up to a read, and its call's range, only with that read's
   * step: whatever ends the run (Stop, a halt, a crash), the history holds exactly the calls whose results follow.
   * [!]: A result that would fill the context (`fits`) is not returned, since it would cost the reads before it, and
   * nothing after it runs; when the error in its place would fill it too, the read leaves no step and no block, as if
   * never written. Nothing runs either once the steps so far fill it, as after a single read. Returns why the turn
   * ends here: Stop, or `haltAfter`'s reason; `undefined` when it goes on. The caller lands `completed`.
   */
  private async runFollowingReads(
    reads: readonly BodyCall[],
    {
      answer,
      reply,
      completed,
      setup,
      signal,
      fits,
      haltAfter,
    }: {
      answer: string;
      reply: ChatEntry & { role: "assistant" };
      completed: ToolStep[];
      setup: CallSetup;
      signal: AbortSignal;
      fits: (completed: readonly ToolStep[]) => boolean;
      haltAfter: (step: ToolStep) => HaltReason | undefined;
    },
  ): Promise<HaltReason | "stopped" | undefined> {
    const { conversation } = setup.turn;
    // [>]: Sized with the note `haltAfter` may add to it: to any error, and to a read only when it repeats the last one.
    const fitsWith = (step: ToolStep) => {
      const note = step.status === "error" ? REPEATED_ERROR_NUDGE : REPEATED_READ_NUDGE;
      const noted = step.status === "error" || completed.at(-1)?.text.startsWith(step.text);
      const text = noted ? `${step.text}\n\n${note}` : step.text;
      return fits([...completed, { ...step, text }]);
    };
    let ended: HaltReason | "stopped" | undefined;
    for (const [index, { name, args, end }] of reads.entries()) {
      if (ended !== undefined || !fits(completed)) break;
      const call = { name, args };
      this.readRun = { conversation, steps: completed, call };
      this.state.callRunning = true;
      this.emit();
      void this.save(conversation);
      const ran = await this.runCall(call, setup, signal, {});
      if (!ran) {
        ended = "stopped";
        break;
      }
      const before = { content: reply.content, call: reply.call };
      reply.content = answer.slice(0, end);
      if (reply.call) reply.call = { ...reply.call, end };
      const returned = fitsWith(ran.step);
      const step: ToolStep = returned
        ? ran.step
        : { ...ran.step, status: "error", text: resultNotReturned(call, reads.slice(index + 1)) };
      if (!returned && !fitsWith(step)) {
        Object.assign(reply, before);
        break;
      }
      // [>]: Taken only now: a read that leaves no step takes none of the limit.
      setup.steps.take();
      ended = haltAfter(step);
      completed.push(step);
      if (!returned) break;
    }
    this.state.callRunning = false;
    this.readRun = undefined;
    return ended;
  }

  /**
   * One call `script` made, run and recorded as a reply's call is (`runCall`), its step staged in `script.steps`
   * rather than the entries: the reply stays the last entry while the script runs. Each completed step shows at once
   * (`ChatState.scriptSteps`) and is saved at once, after the reply in flight, and the script gets the call's result
   * only once that save has settled (or `signal` aborted): a script makes its next call within milliseconds, so
   * without the wait a crash could lose the record of several writes that reached the disk; with it, a crash loses at
   * most the record of the last call, whose save was still landing. A failed save is reported as any other
   * (`storageProblem`) and the script goes on: its steps stay staged and the next save holds them. While the call
   * waits on an approval the call reads as not running; once it ends, the script runs again. A call aborted by the script's own end is staged as any call that settled: the user did not stop it,
   * and its command may have run or its write landed, which Retry's and Edit's warning count. A call that settles after
   * Stop or a navigation changes nothing: its step is dropped, as Stop drops a direct call's, and a write it made is
   * still recorded for undo by the applier. The step staged is the call's trace
   * (`innerStepTrace`); the script settles with the whole result, the tool's `forScript` value when it gave one; never
   * rejects.
   */
  private async runInnerCall(
    call: ToolCall,
    setup: CallSetup,
    signal: AbortSignal,
    script: ScriptRun,
  ): Promise<ToolResult> {
    if (signal.aborted || script.stop.aborted) return stopped(call.name);
    this.state.callRunning = !setup.tools.find((tool) => tool.name === call.name)?.asks;
    this.emit();
    const ran = await this.runCall(call, setup, signal, { inner: true });
    // [!]: Stop's own signal, aborted at once, never `this.script`, cleared only once the reply's call gave up on it.
    if (!ran || script.stop.aborted) return stopped(call.name);
    script.steps.push(ran.step);
    this.state.callRunning = true;
    this.emit();
    await unlessAborted(this.save(script.conversation), signal);
    // [>]: The step keeps a trace; the script gets the whole result, or the tool's own value for it when it has one.
    return ran.result.forScript ?? { status: ran.result.status, text: ran.result.text };
  }

  /**
   * The check command `turn` runs before it ends on its final answer: only once it recorded a write since the last run,
   * at most `MAX_CHECKS` times. `undefined`: the turn ends. A Plan turn writes nothing, so it never has one. Read now,
   * so a command set or cleared during the turn counts.
   */
  private checkDue(turn: Turn): string | undefined {
    return turn.unchecked && turn.checks < MAX_CHECKS ? checkCommand(this.workspaceState) : undefined;
  }

  /**
   * Run the check `command` of `turn`, whose final answer is the reply in flight, and build its step: the run of
   * `run_command`, in the first workspace folder with the usual timeout, its result cut to `budget`, accepted without a click in every mode since
   * the user wrote the command, and so always in the sandbox. A denied command never runs. The step is `auto` once the
   * command was let run, and holds no approval when nothing ran. `undefined` when `signal` (Stop) aborted first: the
   * step is dropped, as a call's is.
   */
  private async runCheck(
    command: string,
    turn: Turn,
    budget: number,
    signal: AbortSignal,
  ): Promise<ToolStep | undefined> {
    turn.unchecked = false;
    turn.checks += 1;
    const step = { role: "tool" as const, name: CHECK_COMMAND, args: { command } };
    const denied = deniedEntry(command, this.readDeniedCommands());
    if (denied !== undefined) return { ...step, status: "error", text: deniedCheckText(denied) };
    this.state.checkRunning = command;
    this.emit();
    // [>]: On its way to the disk before the command ends, so a crash meanwhile keeps the answer.
    void this.save(turn.conversation);
    let ran = false;
    const context: ToolContext = {
      signal,
      requestApproval: async () => {
        ran = true;
        turn.ranCommand = true;
        return { kind: "accept", sandbox: true };
      },
      requestAnswer: async () => ({ kind: "cancel" }),
      skills: [],
      skillRoots: [],
      sentSkillRoots: [],
      changes: turn.changes,
      resultBudget: budget,
    };
    const result = await unlessAborted(
      this.runTool({ name: RUN_COMMAND_TOOL.name, args: { command } }, context),
      signal,
    );
    this.state.checkRunning = undefined;
    if (!result) return undefined;
    return { ...step, status: result.status, text: result.text, ...(ran ? { approval: "auto" as const } : {}) };
  }

  /** The tools a script of a turn in `mode` may name only to be refused: in Plan, those Plan leaves out. */
  private scriptBlocked(mode: Mode | undefined): Readonly<Record<string, string>> {
    if (mode !== "plan") return {};
    const known = PLAN_BLOCKED_TOOLS.filter((name) => this.tools.tools.some((tool) => tool.name === name));
    return Object.fromEntries(known.map((name) => [name, `${name} is not available in Plan mode.`]));
  }

  /** This send's Code Mode decision (`CodeModePort`); a port that rejects despite its contract gives none, logged. */
  private readScriptEnv(signal: AbortSignal): Promise<ScriptEnv | undefined> {
    const port = this.codeMode;
    if (!port) return Promise.resolve(undefined);
    return Promise.resolve()
      .then(() => port.scriptEnv(signal))
      .catch((error: unknown) => {
        console.error("broke-code: could not decide whether Code Mode is on; it is off for this send", error);
        return undefined;
      });
  }

  /** Whether the task list is on now; a port that throws despite its contract turns it off, logged. */
  private readTaskList(): boolean {
    try {
      return this.taskList();
    } catch (error) {
      console.error("broke-code: could not read the task list setting; it is off", error);
      return false;
    }
  }

  /** Whether the display counts and shows the task list: as the turn in flight sends it, else as the setting is now. */
  private taskListShown(): boolean {
    return this.turnTaskListOn ?? this.taskListOn;
  }

  /**
   * The task list setting changed: refresh the panel's list and usage. A turn in flight, and the panel with it, keeps
   * what its send read until it ends.
   */
  taskListChanged(): void {
    this.taskListOn = this.readTaskList();
    this.emit();
  }

  /** Run `call`. A runner that rejects despite its contract gives an `error` result, logged. */
  private runTool(call: ToolCall, context: ToolContext): Promise<ToolResult> {
    return Promise.resolve()
      .then(() => this.tools.run(call, context))
      .catch((error: unknown): ToolResult => {
        console.error("broke-code: tool run failed", call.name, error);
        return { status: "error", text: `${call.name}: the tool failed (${String(error)}).` };
      });
  }

  /** The instruction files; a reader that rejects despite its contract gives none, logged. */
  private readInstructions(): Promise<InstructionFile[]> {
    return Promise.resolve()
      .then(() => this.instructions.read())
      .catch((error: unknown) => {
        console.error("broke-code: could not read the instruction files", error);
        return [];
      });
  }

  /** The skills of this send; a reader that rejects despite its contract gives none and no warning, logged. */
  private readSkills(): Promise<SkillDiscovery> {
    return Promise.resolve()
      .then(() => this.skills.read())
      .catch((error: unknown) => {
        console.error("broke-code: could not read the skills", error);
        return { skills: [], warnings: [] };
      });
  }

  /**
   * Answer `request` for the call running under `signal`, with what the step records of it. A write is accepted at
   * once in Auto-edit and Full access; a command, in Full access, is denied when it matches a denied command and
   * otherwise accepted at once to run in the sandbox; in Ask and Auto-edit, an always-run command no denied command
   * matches is accepted the same way. A command is decided only once the always-run changes still being saved have
   * ended; Stop during that wait cancels it. Otherwise the preview opens and the request shows until the user
   * decides or `signal` aborts, which cancels it. The preview closes as the request ends, whatever ended it; one that finishes
   * opening after Stop is closed at once.
   */
  private async askApproval(
    request: ApprovalRequest,
    signal: AbortSignal,
  ): Promise<{ decision: Decision; approval?: StepApproval }> {
    // [!]: Before the mode and the denied commands are read, so the decision uses the ones in force after the wait.
    if (request.kind === "command") await unlessAborted(alwaysRunSettled(this.workspaceState), signal);
    if (signal.aborted) return { decision: { kind: "cancel" } };
    // [!]: The one place the setting applies. A command accepted without a click runs only in the sandbox.
    const mode = this.readSettingMode();
    if (request.kind === "command" && mode === "fullAccess") {
      const entry = deniedEntry(request.summary, this.readDeniedCommands());
      if (entry !== undefined) return { decision: { kind: "deny", entry } };
      this.state.callRunning = true;
      this.emit();
      return { decision: { kind: "accept", sandbox: true }, approval: "auto" };
    }
    if (request.kind === "write" && mode !== "ask") {
      this.state.callRunning = true;
      this.emit();
      return { decision: { kind: "accept" }, approval: "auto" };
    }
    const alwaysRun = this.alwaysRunEntry(request);
    if (alwaysRun && isAlwaysRun(this.workspaceState, alwaysRun)) {
      this.state.callRunning = true;
      this.emit();
      return { decision: { kind: "accept", sandbox: true }, approval: "auto" };
    }
    this.refuseSecondRequest();
    const preview = request.preview ? await request.preview() : undefined;
    if (signal.aborted) {
      closePreview(preview);
      return { decision: { kind: "cancel" } };
    }
    const id = ++this.requestId;
    const decision = await new Promise<Decision>((resolve) => {
      // [>]: Cleared and published at once, also on Stop, so no state after the stop still shows the buttons.
      const settle = (decision: Decision) => {
        signal.removeEventListener("abort", onAbort);
        this.openApproval = undefined;
        this.state.approval = undefined;
        // [>]: In the same update as the buttons going away, so no state reads as running after Reject or Stop.
        this.state.callRunning = decision.kind === "accept";
        this.emit();
        closePreview(preview);
        resolve(decision);
      };
      const onAbort = () => settle({ kind: "cancel" });
      signal.addEventListener("abort", onAbort, { once: true });
      this.openApproval = { id, request, settle, ...(preview ? { preview } : {}) };
      this.state.approval = {
        id,
        kind: request.kind,
        tool: request.tool,
        summary: request.summary,
        ...(request.namedCwd ? { cwd: request.namedCwd } : {}),
        ...(request.lines ? { lines: { ...request.lines } } : {}),
        ...(preview ? { preview: true as const } : {}),
        ...(alwaysRun ? { alwaysRun: true as const } : {}),
      };
      this.state.callRunning = false;
      this.emit();
      this.reportEvent({ kind: "approvalRequested", request: request.kind, summary: request.summary });
    });
    const approval: StepApproval | undefined =
      decision.kind === "accept" ? "accepted" : decision.kind === "reject" ? "rejected" : undefined;
    return { decision, ...(approval ? { approval } : {}) };
  }

  /**
   * The pair "Always run" remembers for `request`; `undefined` when it may not be always run: a write, or a command a
   * denied command matches. [!]: Asked at each run too, not only when storing, so a stored command the user denies
   * later asks again.
   */
  private alwaysRunEntry({ kind, summary, cwd }: ApprovalRequest): AlwaysRunEntry | undefined {
    if (kind !== "command" || cwd === undefined) return undefined;
    if (deniedEntry(summary, this.readDeniedCommands()) !== undefined) return undefined;
    return { command: summary, cwd };
  }

  /**
   * Answer the `ask_user` question `request` of the call running under `signal`: it shows in `ChatState.question`
   * until the user answers or `signal` aborts, which cancels it. Nothing is reported to the events port: a question
   * raises no notification.
   */
  private async askQuestion(request: AnswerRequest, signal: AbortSignal): Promise<QuestionAnswer> {
    if (signal.aborted) return { kind: "cancel" };
    this.refuseSecondRequest();
    const id = ++this.requestId;
    return new Promise<QuestionAnswer>((resolve) => {
      // [>]: Cleared and published at once, also on Stop, so no state after the stop still shows the question.
      const settle = (answer: QuestionAnswer) => {
        signal.removeEventListener("abort", onAbort);
        this.openQuestion = undefined;
        this.state.question = undefined;
        this.emit();
        resolve(answer);
      };
      const onAbort = () => settle({ kind: "cancel" });
      signal.addEventListener("abort", onAbort, { once: true });
      this.openQuestion = { id, settle };
      this.state.question = { id, question: request.question, options: [...request.options] };
      this.state.callRunning = false;
      this.emit();
    });
  }

  /** At most one request is open at a time, an approval or a question: a call that asks runs alone, and asks once. */
  private refuseSecondRequest(): void {
    if (this.openApproval) throw new Error("another approval request is still open");
    if (this.openQuestion) throw new Error("a question is still open");
  }

  /** The mode setting; a reader that throws despite its contract means Ask, logged. */
  private readSettingMode(): SettingMode {
    try {
      return this.settingMode();
    } catch (error) {
      console.error("broke-code: could not read the mode setting", error);
      return "ask";
    }
  }

  /** The denied commands; a reader that throws despite its contract gives the defaults, logged. */
  private readDeniedCommands(): readonly string[] {
    try {
      return this.deniedCommands();
    } catch (error) {
      console.error("broke-code: could not read the denied commands", error);
      return DEFAULT_DENIED_COMMANDS;
    }
  }

  /**
   * Show change: bring back the preview of approval request `id`, opened again if the user closed it. Ignored unless it
   * is the request open and has a preview; a preview that fails to show is logged, and the request stays open.
   */
  async showChange(id: number): Promise<void> {
    const preview = this.openApproval?.id === id ? this.openApproval.preview : undefined;
    if (!preview) return;
    try {
      await preview.show();
    } catch (error) {
      console.error("broke-code: could not show an approval preview again", error);
    }
  }

  /** The user accepts approval request `id`. Ignored unless it is the request open. */
  approve(id: number): void {
    if (this.openApproval?.id === id) this.openApproval.settle({ kind: "accept" });
  }

  /**
   * "Always run" on approval request `id`: run its command now, in the sandbox, and remember it for this workspace.
   * Ignored unless it is the request open and its command may be always run now, whatever the panel showed; the request
   * then stays open. A failed save does not hold the command back. Never rejects.
   */
  async alwaysRun(id: number): Promise<AlwaysRunChange> {
    const open = this.openApproval;
    if (open?.id !== id) return { kind: "ignored" };
    const entry = this.alwaysRunEntry(open.request);
    if (!entry) {
      // [>]: Denied since the request opened: the action goes, Run and Reject stay.
      if (this.state.approval?.alwaysRun) {
        const { alwaysRun: _denied, ...approval } = this.state.approval;
        this.state.approval = approval;
        this.emit();
      }
      return { kind: "ignored" };
    }
    open.settle({ kind: "accept", sandbox: true });
    try {
      await rememberAlwaysRun(this.workspaceState, entry);
    } catch (error) {
      console.error("broke-code: could not remember an always-run command", error);
      return { kind: "failed", cause: String(error) };
    }
    return { kind: "remembered" };
  }

  /**
   * The user rejects approval request `id`, with `reason` when it holds more than whitespace. Ignored unless it is the
   * request open.
   */
  reject(id: number, reason?: string): void {
    if (this.openApproval?.id !== id) return;
    const trimmed = reason?.trim();
    this.openApproval.settle(trimmed ? { kind: "reject", reason: trimmed } : { kind: "reject" });
  }

  /**
   * The user answers question `id` with `text`, an option's or typed, as the protocol checked it (trimmed, not empty).
   * Ignored unless it is the question open.
   */
  answer(id: number, text: string): void {
    if (this.openQuestion?.id === id) this.openQuestion.settle({ kind: "answer", text });
  }

  stop(): void {
    this.reply?.abort.abort();
  }

  /**
   * Show a new, empty conversation; the one shown stays listed if it has entries. A reply in flight is stopped at
   * once and saved in its own record. The one method behind the New chat button and `/new`.
   */
  newChat(): Promise<void> {
    this.stop();
    this.returnQueue();
    return this.navigate(async () => {
      await this.settleReply();
      this.show(this.freshConversation());
    });
  }

  /**
   * Show saved conversation `id`, stopping a reply in flight first. Missing, invalid, or deleted by an earlier
   * request -> `notFound`, and its row is dropped; a read that fails -> `openFailed`.
   */
  openConversation(id: string): Promise<void> {
    if (id !== this.conversation.id) {
      this.stop();
      this.returnQueue();
    }
    return this.navigate(async () => {
      if (id === this.conversation.id) return;
      await this.settleReply();
      let record: ConversationRecord | undefined;
      try {
        record = await this.store.load(id);
      } catch (error) {
        return this.report({ kind: "openFailed", cause: String(error) }, "could not open a conversation", error);
      }
      if (!record) return this.notFound(id);
      // [>]: A send may have started while the file was read; stop it too, it is saved in its own record.
      await this.settleReply();
      this.show(this.fromRecord(record));
    });
  }

  /**
   * Delete saved conversation `id` from disk, then from the list. The one shown -> its reply stopped at request time
   * and a new one shown first. Another row -> the reply keeps running. A failed delete keeps the row and is reported.
   */
  deleteConversation(id: string): Promise<void> {
    if (id === this.conversation.id) {
      this.stop();
      this.returnQueue();
    }
    return this.navigate(async () => {
      if (id === this.conversation.id) {
        await this.settleReply();
        this.show(this.freshConversation());
      }
      await this.remove(id);
    });
  }

  /**
   * Run `operation` after every navigation asked before it. A user request first clears the open or not-found error
   * it supersedes, never a listing error; its own failure is reported by itself.
   */
  private navigate(operation: () => Promise<void>, clearsOpenError = true): Promise<void> {
    return this.navigation.run(async () => {
      const problem = this.state.storageProblem?.kind;
      if (clearsOpenError && (problem === "notFound" || problem === "openFailed")) {
        this.state.storageProblem = undefined;
        this.emit();
      }
      await operation();
    });
  }

  /** Stop the reply in flight, if any, and wait until its last save is handed to the store. */
  private async settleReply(): Promise<void> {
    const reply = this.reply;
    if (!reply) return;
    reply.abort.abort();
    await reply.settled;
  }

  /**
   * Delete the conversations past the 50 kept, oldest first, sparing the one shown when this runs and any whose record
   * cannot be loaded and validated. Never stops the reply: the reply's own save queued this prune, and the conversation
   * shown does not change.
   */
  private async prune(): Promise<void> {
    const tried = new Set<string>();
    let lastFailure: StorageProblem | undefined;
    for (;;) {
      // [>]: A tried row is kept like the shown one, so the excess is still counted over every row and the next
      // oldest untried one is picked. Each pass adds to `tried` or settles a row's time, so the loop ends.
      const id = conversationsOverLimit(this.state.conversations, [this.conversation.id, ...tried])[0];
      if (id === undefined) {
        // [>]: A later successful delete clears a `deleteFailed` problem, which would hide an earlier failed check or
        // failed delete.
        if (lastFailure && this.state.storageProblem === undefined) {
          this.state.storageProblem = lastFailure;
          this.emit();
        }
        return;
      }
      // [>]: A listed row may come from a summary older than its record (one a build without summaries left behind),
      // so the record decides before a delete: a newer one corrects the row, and the oldest is picked again.
      let record: ConversationRecord | undefined;
      try {
        record = await this.store.load(id);
      } catch (error) {
        tried.add(id);
        lastFailure = { kind: "deleteFailed", cause: String(error) };
        this.report(lastFailure, "could not check a conversation to prune", error);
        continue;
      }
      if (!record) {
        // [>]: Only a record validated here is deleted. One that is invalid or of another version (a newer build's,
        // after a downgrade) is user data this build cannot read, so it stays on disk and in the list, where the user
        // can delete it. A missing one has nothing left to delete; the next listing drops its summary.
        tried.add(id);
        console.error("broke-code: kept a conversation to prune whose record is missing or invalid", id);
        continue;
      }
      const row = this.state.conversations.find((summary) => summary.id === id);
      if (row && record.updatedAt !== row.updatedAt) {
        const others = this.state.conversations.filter((summary) => summary.id !== id);
        this.setConversations([summarize(record), ...others]);
        continue;
      }
      tried.add(id);
      lastFailure = (await this.remove(id)) ?? lastFailure;
    }
  }

  /**
   * Each mention of `text`, read in parallel; `signal` (Stop) ends the reads that can stop, such as a PDF's. A reader
   * that rejects despite its contract yields `unreadable`.
   */
  private readMentions(text: string, picked: readonly string[], signal: AbortSignal): Promise<ReadMention[]> {
    return Promise.all(
      findMentions(text, picked).map((path) =>
        this.mentions.read(path, signal).catch((error: unknown): ReadMention => {
          console.error("broke-code: could not read mention", path, error);
          const kind = reservedMention(path) ?? (path.endsWith("/") ? "folder" : "file");
          return { path, kind, status: "unreadable", content: "", omitted: 0, cause: String(error) };
        }),
      ),
    );
  }

  private freshConversation(): Conversation {
    return { id: newConversationId(), createdAt: this.now(), entries: [] };
  }

  private fromRecord(record: ConversationRecord): Conversation {
    const entries = record.entries.map((stored): ChatEntry => {
      if (stored.role !== "user") return stored;
      const { modelText, ...entry } = stored;
      this.modelText.set(entry, modelText);
      return entry;
    });
    return { id: record.id, createdAt: record.createdAt, entries };
  }

  /** `id` cannot be shown: drop its row and say so. */
  private notFound(id: string): void {
    this.setConversations(this.state.conversations.filter((summary) => summary.id !== id));
    this.report({ kind: "notFound" }, "saved conversation missing, invalid, or deleted", id);
  }

  private toRecord(conversation: Conversation): ConversationRecord {
    // [>]: A script or a run of reads in flight saves the steps completed after the reply in flight, which a reload stops.
    const inFlight = this.script ?? this.readRun;
    const staged = inFlight?.conversation === conversation ? inFlight.steps : [];
    const entries = [...conversation.entries, ...staged].map(
      (entry): StoredEntry =>
        entry.role === "user" ? { ...entry, modelText: this.modelText.get(entry) ?? entry.content } : { ...entry },
    );
    const { id, createdAt, provider, model } = conversation;
    return {
      version: CONVERSATION_VERSION,
      id,
      createdAt,
      updatedAt: this.now(),
      ...(provider !== undefined ? { provider } : {}),
      ...(model !== undefined ? { model } : {}),
      entries,
    };
  }

  /** Put `conversation` in front, as the one shown and reopened at the next window load. Navigation only. */
  private show(conversation: Conversation): void {
    // [>]: The held changes belong to the conversation shown: another one never gets its button or outcome.
    this.lastTurn = undefined;
    this.heldTurn = undefined;
    this.undoOutcome = undefined;
    this.reported = undefined;
    this.conversation = conversation;
    this.state.conversationId = conversation.id;
    this.state.entries = conversation.entries;
    this.rememberConversation();
    this.emit();
  }

  /** Save `conversation` within 500 ms, unless a save is already pending. */
  private saveSoon(conversation: Conversation): void {
    if (conversation.saveTimer !== undefined) return;
    conversation.saveTimer = setTimeout(() => void this.save(conversation), SAVE_INTERVAL_MS);
  }

  /**
   * Save `conversation` now, replacing a pending throttled save. Then list it, and past 50 kept queue a prune behind
   * the navigation asked so far. Not written: no entries, no storage directory, or deleted meanwhile (the store
   * drops it). Settles once the write has; never rejects, a failure is reported.
   */
  private save(conversation: Conversation): Promise<void> {
    clearTimeout(conversation.saveTimer);
    conversation.saveTimer = undefined;
    if (conversation.entries.length === 0) return Promise.resolve();
    const record = this.toRecord(conversation);
    return this.store.save(record).then(
      (saved) => {
        if (!saved) return;
        if (this.state.storageProblem?.kind === "saveFailed") this.state.storageProblem = undefined;
        const others = this.state.conversations.filter((summary) => summary.id !== record.id);
        this.setConversations([summarize(record), ...others]);
        if (conversationsOverLimit(this.state.conversations, [this.conversation.id]).length > 0) {
          void this.navigate(() => this.prune(), false);
        }
      },
      (error: unknown) =>
        this.report({ kind: "saveFailed", cause: String(error) }, "could not save the conversation", error),
    );
  }

  /**
   * Delete `id` from disk, then from the list. A failed delete keeps the row, is reported, and is returned; a success
   * returns nothing.
   */
  private async remove(id: string): Promise<StorageProblem | undefined> {
    try {
      await this.store.remove(id);
    } catch (error) {
      const problem: StorageProblem = { kind: "deleteFailed", cause: String(error) };
      this.report(problem, "could not delete a conversation", error);
      return problem;
    }
    if (this.state.storageProblem?.kind === "deleteFailed") this.state.storageProblem = undefined;
    this.setConversations(this.state.conversations.filter((summary) => summary.id !== id));
    return undefined;
  }

  /** Newest first. */
  private setConversations(conversations: ConversationSummary[]): void {
    this.state.conversations = conversations.sort((a, b) => b.updatedAt - a.updatedAt);
    this.emit();
  }

  /** Log `error` and show `problem` in the panel. */
  private report(problem: StorageProblem, what: string, error: unknown): void {
    console.error(`broke-code: ${what}`, error);
    this.state.storageProblem = problem;
    this.emit();
  }

  /** Log `error` and show the listing failure in the panel, beside any `storageProblem`. */
  private reportList(cause: string, what: string, error: unknown): void {
    console.error(`broke-code: ${what}`, error);
    this.state.listFailed = { cause };
    this.emit();
  }

  /**
   * The messages of `conversation`'s next request: `budget.system`, then its history, the oldest tool results left out
   * when the whole would fill `budget.contextSize` (see `toHistory`); `leftOut` counts them.
   */
  private requestMessages(
    conversation: Conversation,
    budget: HistoryBudget,
  ): { messages: ChatMessage[]; leftOut: number } {
    const history = toHistory(conversation.entries, (entry) => this.modelText.get(entry) ?? entry.content, budget);
    return { messages: [{ role: "system", content: budget.system }, ...history.messages], leftOut: history.leftOut };
  }

  /**
   * The tools, the system prompt and, for a native provider, the `tools` field of a request built from `promptParts`
   * (ADR 0009), as the task list is on or off; composed again only when one of these changed.
   */
  private requestShape(native: boolean, taskListOn: boolean): RequestShape {
    const kept = this.shape;
    if (kept && kept.parts === this.promptParts && kept.native === native && kept.taskListOn === taskListOn)
      return kept;
    const { instructions, skills, mode } = this.promptParts;
    const tools = withTaskList(this.promptParts.tools, taskListOn);
    const system = composeSystemPrompt(tools, instructions, skills, mode, native);
    const definitions = native ? toolDefinitions(tools) : undefined;
    this.shape = { tools, system, definitions, parts: this.promptParts, native, taskListOn };
    return this.shape;
  }

  /** Characters per token of `model` of `provider` (`ProviderSupport.ratio`); 4 without both. */
  private ratioOf(provider: Provider | undefined, model: string | undefined): number {
    return provider && model ? this.providerSupport.ratio(provider, model) : DEFAULT_RATIO;
  }

  /** Characters per token of the selected model. */
  private selectedRatio(): number {
    return this.ratioOf(this.currentProvider(), this.state.model);
  }

  private currentProvider(): Provider | undefined {
    return this.providers.find((provider) => provider.name === this.state.provider);
  }

  private async accessOf(provider: Provider): Promise<ProviderAccess> {
    return { provider, apiKey: await this.apiKeys.get(provider.name) };
  }

  private remember(): void {
    const choice: LastChoice | undefined = this.state.provider
      ? { provider: this.state.provider, ...(this.state.model ? { model: this.state.model } : {}) }
      : undefined;
    this.workspaceState.update(LAST_CHOICE_KEY, choice).then(undefined, (error: unknown) => {
      // [>]: Losing remembered choice only costs a re-pick next session -> log, don't interrupt chat.
      console.error("broke-code: could not remember provider and model choice", error);
    });
  }

  private rememberConversation(): void {
    this.workspaceState.update(CURRENT_CONVERSATION_KEY, this.conversation.id).then(undefined, (error: unknown) => {
      // [>]: Losing the pointer only shows a new conversation at the next load; the old one stays listed.
      console.error("broke-code: could not remember the current conversation", error);
    });
  }

  /**
   * Estimate of the next request of the conversation shown, as it would be sent, the completed reads of a run in flight
   * included, against `model`'s context size, and the count of tool results it leaves out, when any. Full, the summary request is sized too, as a turn and `/compact`
   * size it: when it does not fit either, no summary can free the context (`summaryHalts`).
   */
  private contextUsage(provider: Provider | undefined, model: string | undefined): ContextUsage {
    const context = contextOf(this.limits, model);
    const ratio = this.ratioOf(provider, model);
    const conversation = this.conversation;
    const taskListOn = this.taskListShown();
    const { system, definitions } = this.requestShape(provider?.nativeToolCalls === true, taskListOn);
    const taskList = taskListOn ? sentTaskList(conversation.entries) : undefined;
    const budget = { system, contextSize: context.size, ratio, tools: definitions, taskList };
    const reads = this.readRun?.conversation === conversation ? this.readRun.steps : [];
    const entries = [...conversation.entries, ...reads];
    const { messages, leftOut } = this.requestMessages({ ...conversation, entries }, budget);
    const used = estimateTokens(messages, ratio, definitions);
    const full = fillsContext(used, context.size) ? this.fullContextOutcome(entries, context.size, ratio) : undefined;
    return {
      used,
      ...context,
      ...(leftOut > 0 ? { leftOut } : {}),
      ...(this.reported ? { reported: this.reported } : {}),
      ...(full ? { full } : {}),
    };
  }

  /** What the next turn does on a full context: summarize first, halt, or halt with no summary able to fit. */
  private fullContextOutcome(
    entries: readonly ChatEntry[],
    contextSize: number,
    ratio: number,
  ): NonNullable<ContextUsage["full"]> {
    const summary = this.summaryMessages(entries, this.instructionFiles);
    if (fillsContext(estimateTokens(summary, ratio), contextSize)) return "summaryHalts";
    return this.limits.autoCompact ? "compacts" : "halts";
  }

  private emit(): void {
    const script = this.script;
    this.state.scriptSteps = script?.conversation === this.conversation ? [...script.steps] : undefined;
    const reads = this.readRun;
    this.state.readRun =
      reads?.conversation === this.conversation ? { steps: [...reads.steps], call: reads.call } : undefined;
    this.state.taskList = this.taskListShown() ? currentTaskList(this.conversation.entries) : undefined;
    this.state.context = this.contextUsage(this.currentProvider(), this.state.model);
    this.state.undo = this.undoState();
    this.state.changedFiles = this.changedRows().map(({ realPath: _, ...row }) => row);
    this.closeGoneDiffs();
    this.publish(this.state);
  }
}

/** `work`'s result, or `undefined` as soon as `signal` aborts (already aborted included). */
function unlessAborted<T>(work: Promise<T>, signal: AbortSignal): Promise<T | undefined> {
  if (signal.aborted) return Promise.resolve(undefined);
  return new Promise((resolve, reject) => {
    const onAbort = () => resolve(undefined);
    signal.addEventListener("abort", onAbort, { once: true });
    work.then(resolve, reject).finally(() => signal.removeEventListener("abort", onAbort));
  });
}

/** Close `preview`, if any; a failure is logged, since the request has already ended. */
function closePreview(preview: Preview | undefined): void {
  if (!preview) return;
  Promise.resolve()
    .then(() => preview.close())
    .catch((error: unknown) => console.error("broke-code: could not close an approval preview", error));
}

/**
 * How the turn whose last reply is `reply` ended, for the events port; `undefined` for a reply that ended `stopped`,
 * or is still in flight.
 */
function turnEnd(reply: ChatEntry & { role: "assistant" }): TurnEnd | undefined {
  switch (reply.status) {
    case "done":
      return { status: "done" };
    case "failed":
      // [>]: Every failed reply carries its error; one without it is a bug of broke-code, reported as such.
      return {
        status: "failed",
        error: reply.error ?? { kind: "internal", message: "the reply failed without an error" },
      };
    case "halted":
      // [>]: `settle` sets the reason with the status (see `ChatEntry.haltReason`); without one there is nothing to say.
      return reply.haltReason === undefined ? undefined : { status: "halted", reason: reply.haltReason };
    default:
      return undefined;
  }
}

/**
 * `tools`, which hold `update_tasks`, as a request offers them: without it while the task list is off; while it is on,
 * `run_script` says that a script cannot call it.
 */
function withTaskList(tools: readonly ToolSpec[], on: boolean): readonly ToolSpec[] {
  if (!on) return tools.filter((tool) => tool !== UPDATE_TASKS_TOOL);
  return tools.map((tool) => (tool === RUN_SCRIPT_TOOL ? RUN_SCRIPT_TOOL_WITH_TASKS : tool));
}

/** The current task list of `entries` as a request ends with it; `undefined` without one. */
function sentTaskList(entries: readonly ChatEntry[]): string | undefined {
  const tasks = currentTaskList(entries);
  return tasks && taskListText(tasks);
}

function waitingReply(): ChatEntry & { role: "assistant" } {
  return { role: "assistant", reasoning: "", content: "", status: "waiting" };
}

/**
 * The real folders of the skills loaded in `entries`: each `ok` `load_skill` step's name and each user entry's skill
 * loaded with `/<name>`, found in `discovered` (the send's skills). A step that failed, or was stopped, and a skill
 * whose `SKILL.md` could not be read at send loaded nothing; a skill no longer discovered is no longer readable.
 * Derived from the entries, so a reopened conversation keeps its loaded skills.
 */
function loadedSkillRoots(entries: readonly ChatEntry[], discovered: readonly Skill[]): string[] {
  const names = new Set(
    entries.flatMap((entry) => {
      if (entry.role === "user") return entry.skill?.status === "loaded" ? [entry.skill.name] : [];
      return entry.role === "tool" && entry.name === "load_skill" && entry.status === "ok" ? [entry.args.name] : [];
    }),
  );
  return discovered.filter((skill) => names.has(skill.name)).map((skill) => skill.root);
}

/**
 * What a reply's request offered as tools, which decides how its reply is read (ADR 0009): `body`, the tools whose body
 * calls the stream's cut scans for (`replyCut`); `native`, the definitions the request carries as `tools`. Absent for
 * a request that offers none, the summary's.
 */
type StreamedTools = { body: readonly ToolSpec[] } | { native: readonly ToolDefinition[] };

/**
 * What a turn composes its requests' prompt from: its tools before `withTaskList`, the instruction files, the skills,
 * the mode.
 */
type PromptParts = {
  tools: readonly ToolSpec[];
  instructions: readonly InstructionFile[];
  skills: readonly Skill[];
  mode: Mode | undefined;
};

/** The tools a request offers, its system prompt, and its `tools` field when native. */
type RequestShape = { tools: readonly ToolSpec[]; system: string; definitions: readonly ToolDefinition[] | undefined };

/**
 * What a turn does with a reply: `none`, its final answer; `call`, the call to run, its block at `start`-`end` of the
 * answer (empty at the end for a native call), and the reads that run after it (`followingReads`, none for a native
 * call); `blocked`, a call to a tool Plan leaves out, its block ending at `end`;
 * `malformed`, a message for the model, `name` the step's tool name. `forged`: as in `ParsedReply`.
 */
type ReplyReading =
  | { kind: "none" }
  | (BodyCall & { following: readonly BodyCall[] })
  | { kind: "blocked"; name: string; end: number }
  | { kind: "malformed"; name: string; message: string; start: number; end: number; forged?: true };

/** A body reply's `answer` read against `tools` (ADR 0001). */
function readBodyReply(answer: string, tools: readonly ToolSpec[], mode: Mode | undefined): ReplyReading {
  const parsed = parseToolCall(answer, tools);
  if (parsed.kind === "none") return parsed;
  if (parsed.kind === "call") return { ...parsed, following: followingReads(answer, parsed, tools) };
  // [!]: A forged result is no call: never named after the `<tool_result>` tag it may open with.
  const name = parsed.forged ? "unknown" : malformedToolName(answer, parsed);
  if (mode === "plan" && PLAN_BLOCKED_TOOLS.includes(name)) return { kind: "blocked", name, end: parsed.end };
  return { ...parsed, name };
}

/**
 * A native reply read against `tools` (ADR 0009): its answer and its first call. A call is checked before the empty
 * answer rule, a cut-off reply's call never runs, and a Plan-blocked tool gets the Plan step before any other check.
 */
function readNativeReply(
  answer: string,
  call: NativeToolCall | undefined,
  truncated: boolean,
  tools: readonly ToolSpec[],
  mode: Mode | undefined,
): ReplyReading {
  const end = answer.length;
  if (!call) {
    if (answer.trim() !== "") return { kind: "none" };
    return { kind: "malformed", name: "unknown", message: EMPTY_REPLY, start: 0, end: 0 };
  }
  const name = toolTagName(call.name);
  if (truncated) {
    const message = `Your ${name} call was cut off at your output limit, so it did not run. Make it smaller, such as a write split into edits.`;
    return { kind: "malformed", name, message, start: end, end };
  }
  if (mode === "plan" && PLAN_BLOCKED_TOOLS.includes(call.name)) return { kind: "blocked", name, end };
  const read = readNativeCall(call.name, call.arguments, tools);
  if (read.kind === "call") return { ...read, start: end, end, following: [] };
  return { kind: "malformed", name, message: read.message, start: end, end };
}

/**
 * The tag name a malformed block of `answer` opens with, a known tool or not, or `unknown` when none can be read.
 * [!]: The name matches the parser's tag pattern (`[a-z][a-z0-9_]*`), so it is safe inside the quoted `tool`
 * attribute; any other text gives `unknown`.
 */
function malformedToolName(answer: string, parsed: ParsedReply & { kind: "malformed" }): string {
  return /^<([a-z][a-z0-9_]*)>/.exec(answer.slice(parsed.start))?.[1] ?? "unknown";
}

/**
 * The files of `before` no longer in `changes`, which only a restore or a removal takes out: each as restored, or as
 * removed when the writes created it. Named as the model wrote them, for an undo that failed before naming its files.
 */
function undoneSince(before: RecordedFile[], changes: RecordedChanges): UndoneFile[] {
  return before
    .filter(({ realPath }) => !changes.has(realPath))
    .map(({ path, original }) => ({ path, status: original === undefined ? "removed" : "restored" }));
}

/**
 * Each restore outcome as the chat names it: the file as the file index writes it, relative to the workspace folder
 * that holds it as it resolves now, else as the model wrote it at the first write.
 */
async function undoneFiles(roots: WorkspaceRoot[], outcomes: RestoreOutcome[]): Promise<UndoneFile[]> {
  const realRoots = await realWorkspaceRoots(roots);
  return outcomes.map(({ realPath, path, ...outcome }) => ({
    path: workspacePath(realRoots, realPath) ?? path,
    ...outcome,
  }));
}

/** What the chat shows and keeps of a read mention: no content. */
function toResult({ path, kind, status, lines, range, failedFolders }: ReadMention): MentionResult {
  return {
    path,
    kind,
    status,
    ...(lines !== undefined ? { lines } : {}),
    ...(range !== undefined ? { range } : {}),
    ...(failedFolders !== undefined ? { failedFolders } : {}),
  };
}
