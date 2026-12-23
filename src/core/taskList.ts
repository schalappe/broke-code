/**
 * @module taskList
 * The experimental task list (ADR 0010): the user setting `brokeCode.taskList`, the `update_tasks` tool, which replaces
 * the list, the current list as the conversation's entries hold it (`currentTaskList`), and its text as a request
 * carries it (`taskListText`). Nothing is stored beside the entries. No `vscode` import. Model-facing text is English
 * and never localized.
 */
import type { InspectedSetting } from "./approval";
import type { ChatEntry, Task } from "./protocol";
import type { ToolSpec } from "./toolCalls";
import { excerpt, type ToolCall, type ToolResult } from "./tools";

const TOOL = "update_tasks";
const MAX_TASKS = 20;
const MAX_TASK_LENGTH = 200;

/** The tool as the model sees it: for the system prompt, the body tool call parser, and native definitions. */
export const UPDATE_TASKS_TOOL: ToolSpec = {
  name: TOOL,
  description:
    "Write or update your task list for the current request. Each call replaces the whole list. The user sees the list, and it comes back to you at the end of each message while a task is open. It changes no file.",
  args: [
    {
      name: "tasks",
      required: true,
      description:
        "The whole list, one task per line, at most 20 of up to 200 characters each. Start each line with [ ] (to do), [>] (in progress, one task at most), or [x] (done), then a space and the task.",
    },
  ],
};

/**
 * Whether the task list is on: only the user (`globalValue`) value `true` turns it on, so a workspace `settings.json`
 * never does. The manifest's `application` scope already makes VS Code ignore a workspace value; reading `globalValue`
 * keeps that explicit here.
 */
export function taskListSetting(inspected: InspectedSetting | undefined): boolean {
  return inspected?.globalValue === true;
}

const MARKERS: Readonly<Record<Task["state"], string>> = { open: "[ ]", current: "[>]", done: "[x]" };

/** Run `update_tasks`: check the list. The step the turn records is the list itself, so nothing else is kept. */
export function updateTasks(call: ToolCall): ToolResult {
  const read = readTasks(call.args.tasks ?? "");
  if ("problem" in read) return { status: "error", text: `${TOOL}: ${read.problem}` };
  const done = read.tasks.filter((task) => task.state === "done").length;
  return { status: "ok", text: `Task list updated: ${done} of ${read.tasks.length} done.` };
}

/** The tasks `text` lists, one per line, blank lines dropped, or what is wrong with it and how to fix it. */
function readTasks(text: string): { tasks: Task[] } | { problem: string } {
  const tasks: Task[] = [];
  for (const [index, raw] of text.split("\n").entries()) {
    const line = raw.trim();
    if (line === "") continue;
    const [, marker, task] = /^(\[[ >x]\])\s+(.+)$/.exec(line) ?? [];
    const state = (Object.keys(MARKERS) as Task["state"][]).find((name) => MARKERS[name] === marker);
    if (state === undefined || task === undefined) {
      return {
        problem: `line ${index + 1} is not a task: ${excerpt(line)}. Start each line with [ ] (to do), [>] (in progress), or [x] (done), then a space and the task.`,
      };
    }
    if (task.length > MAX_TASK_LENGTH) {
      return { problem: `the task on line ${index + 1} is longer than ${MAX_TASK_LENGTH} characters. Shorten it.` };
    }
    tasks.push({ text: task, state });
  }
  if (tasks.length === 0) {
    return {
      problem:
        "the list is empty. Give the whole list in tasks, one task per line, each starting with [ ], [>], or [x].",
    };
  }
  if (tasks.length > MAX_TASKS) {
    return { problem: `${tasks.length} tasks given; give at most ${MAX_TASKS}. Group the small ones.` };
  }
  const current = tasks.filter((task) => task.state === "current").length;
  if (current > 1) {
    return {
      problem: `${current} tasks are marked [>]. Mark only the one you work on now, and the others [ ] or [x].`,
    };
  }
  return { tasks };
}

/**
 * The current list of the conversation: the latest `ok` `update_tasks` step's, whatever a summary replaced since. A
 * finished one (every task done) is current only until the turn that finished it ends; `undefined` then, and without a
 * list. The requests send exactly the list the panel shows. A saved step whose list no longer reads gives none.
 */
export function currentTaskList(entries: readonly ChatEntry[]): Task[] | undefined {
  const at = entries.findLastIndex((entry) => entry.role === "tool" && entry.name === TOOL && entry.status === "ok");
  const step = entries[at];
  if (step?.role !== "tool") return undefined;
  const read = readTasks(step.args.tasks ?? "");
  if ("problem" in read) return undefined;
  const finished = read.tasks.every((task) => task.state === "done");
  return finished && !turnGoesOn(entries, at) ? undefined : read.tasks;
}

/**
 * Whether the turn of the step at `index` is still in flight: no later user message, and a reply waiting or streaming
 * last. A summary in flight reads as the turn's end, since `/compact`'s cannot be told from an automatic one yet.
 */
function turnGoesOn(entries: readonly ChatEntry[], index: number): boolean {
  const last = entries.at(-1);
  if (last?.role !== "assistant" || last.summary) return false;
  if (last.status !== "waiting" && last.status !== "streaming") return false;
  return !entries.slice(index).some((entry) => entry.role === "user");
}

/** The list as a request ends with it, in the form the model writes it. */
export function taskListText(tasks: readonly Task[]): string {
  const lines = tasks.map((task) => `${MARKERS[task.state]} ${task.text}`);
  return [`Your task list, to keep up to date with ${TOOL}:`, ...lines].join("\n");
}
