/**
 * @module checkCommand
 * The check command: a shell command the user sets for the workspace, which an agent turn that wrote a file runs once
 * it reaches its final answer (`ChatController.runCheck`). Its storage, the texts the model reads, and the reading of
 * its steps in a conversation. No `node:` or `vscode` import: the webview loads it.
 */
import type { ChoiceStore } from "./chatController";
import { isAutomaticSummary } from "./history";
import type { ChatEntry } from "./protocol";

/** The name of the check command's tool step. Never an offered tool: a call by that name is an unknown one. */
export const CHECK_COMMAND = "check_command";

/** Times the check command runs in one turn: once, then once more after the model wrote again. */
export const MAX_CHECKS = 2;

/**
 * [!]: The workspace memento, never a setting: the command runs without a click, so a repository must not be able to
 * ship one in its `settings.json`.
 */
const CHECK_COMMAND_KEY = "brokeCode.checkCommand";

/** The check command of the workspace, trimmed; `undefined` while none is set, or when the stored value is no text. */
export function checkCommand(store: ChoiceStore): string | undefined {
  const value = store.get<unknown>(CHECK_COMMAND_KEY);
  return typeof value === "string" ? value.trim() || undefined : undefined;
}

/** Set the check command of the workspace to `text`, trimmed; a blank one clears it. Rejects when the save fails. */
export function saveCheckCommand(store: ChoiceStore, text: string): PromiseLike<void> {
  return store.update(CHECK_COMMAND_KEY, text.trim() || undefined);
}

/** The sentence after the result of a check that failed, the `run`th of its turn: what the model does next. */
export function checkRequest(run: number): string {
  return run < MAX_CHECKS
    ? "This check runs when you finish a turn that changed files. Fix the cause, or explain what blocks it."
    : "The check failed again and it will not run again in this turn: tell the user what still fails and what blocks it.";
}

/** The text of a check refused by `entry` of the denied commands; the user and the model both read it. */
export function deniedCheckText(entry: string): string {
  return `The check command matches "${entry}", a denied command. Nothing ran.`;
}

type CheckStep = ChatEntry & { role: "tool" };

/** Whether `entry` is a run of the check command; a model's own call by that name is a `malformed` step, never one. */
export function isCheckStep(entry: ChatEntry | undefined): entry is CheckStep {
  return entry?.role === "tool" && entry.name === CHECK_COMMAND && entry.status !== "malformed";
}

/** The last check of the turn whose entries end at `index` (included); `undefined` when it ran none. */
export function lastCheck(entries: readonly ChatEntry[], index: number): CheckStep | undefined {
  for (let at = index; at >= 0; at--) {
    const entry = entries[at];
    if (entry?.role === "user") return undefined;
    if (isCheckStep(entry)) return entry;
  }
  return undefined;
}

/**
 * The last check of the turn whose last reply is at `reply`, which says whether that turn ended on a check that did not
 * pass, however many replies came after it. `undefined` for a reply the turn goes on after: another reply, or a summary
 * still in flight or automatic. A `/compact` summary comes after the turn.
 */
export function endingCheck(entries: readonly ChatEntry[], reply: number): CheckStep | undefined {
  let end = reply + 1;
  while (entries[end]?.role === "tool") end++;
  const next = entries[end];
  if (next?.role === "assistant") {
    const compacted = next.summary && next.status !== "waiting" && next.status !== "streaming";
    if (!compacted || isAutomaticSummary(next, entries[end + 1])) return undefined;
  }
  return lastCheck(entries, end - 1);
}
