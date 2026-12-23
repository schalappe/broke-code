import { describe, expect, test } from "bun:test";
import type { ChatEntry, ReplyStatus } from "./protocol";
import { currentTaskList, taskListSetting, taskListText, updateTasks } from "./taskList";

const update = (tasks: string) => updateTasks({ name: "update_tasks", args: { tasks } });

describe("updateTasks", () => {
  test("accepts the three markers, blank lines and spaces around a task dropped, and says how many are done", () => {
    expect(update("[x] read the parser\n\n  [>] fix it  \n[ ] run the tests")).toEqual({
      status: "ok",
      text: "Task list updated: 1 of 3 done.",
    });
  });

  test("accepts a list with no task in progress, and a finished one", () => {
    expect(update("[ ] a\n[ ] b").status).toBe("ok");
    expect(update("[x] a\n[x] b")).toEqual({ status: "ok", text: "Task list updated: 2 of 2 done." });
  });

  test("refuses an empty list, saying how to write one", () => {
    for (const tasks of ["", " \n "]) {
      expect(update(tasks)).toEqual({
        status: "error",
        text: "update_tasks: the list is empty. Give the whole list in tasks, one task per line, each starting with [ ], [>], or [x].",
      });
    }
    expect(updateTasks({ name: "update_tasks", args: {} }).status).toBe("error");
  });

  test("refuses a line without a marker and a text, naming the line as written", () => {
    for (const line of ["fix it", "- [ ] fix it", "[] fix it", "[ ]", "[>]fix it", "[y] fix it"]) {
      const { status, text } = update(`[x] a\n\n${line}`);
      expect(status).toBe("error");
      expect(text).toStartWith("update_tasks: line 3 is not a task: ");
      expect(text).toContain(line);
      expect(text).toEndWith(
        "Start each line with [ ] (to do), [>] (in progress), or [x] (done), then a space and the task.",
      );
    }
  });

  test("takes 20 tasks and refuses 21", () => {
    const list = (count: number) => Array.from({ length: count }, (_, index) => `[ ] task ${index}`).join("\n");
    expect(update(list(20)).status).toBe("ok");
    expect(update(list(21))).toEqual({
      status: "error",
      text: "update_tasks: 21 tasks given; give at most 20. Group the small ones.",
    });
  });

  test("takes a task of 200 characters and refuses 201, naming its line", () => {
    expect(update(`[ ] ${"a".repeat(200)}`).status).toBe("ok");
    expect(update(`[x] a\n[ ] ${"a".repeat(201)}`)).toEqual({
      status: "error",
      text: "update_tasks: the task on line 2 is longer than 200 characters. Shorten it.",
    });
  });

  test("refuses two tasks in progress", () => {
    expect(update("[>] a\n[>] b")).toEqual({
      status: "error",
      text: "update_tasks: 2 tasks are marked [>]. Mark only the one you work on now, and the others [ ] or [x].",
    });
  });
});

describe("currentTaskList", () => {
  const user: ChatEntry = { role: "user", content: "Do it", mentions: [] };
  const reply = (status: ReplyStatus, summary?: true): ChatEntry => ({
    role: "assistant",
    reasoning: "",
    content: "x",
    status,
    ...(summary ? { summary } : {}),
  });
  const step = (tasks: string, status: "ok" | "error" | "malformed" = "ok"): ChatEntry => ({
    role: "tool",
    name: "update_tasks",
    args: { tasks },
    status,
    text: "",
  });
  const open = [
    { text: "a", state: "done" as const },
    { text: "b", state: "current" as const },
    { text: "c", state: "open" as const },
  ];

  test("is the latest ok step's list, whatever failed after it", () => {
    const entries = [user, reply("done"), step("[ ] old"), reply("done"), step("[x] a\n[>] b\n[ ] c")];
    expect(currentTaskList(entries)).toEqual(open);
    expect(currentTaskList([...entries, step("nonsense", "error"), step("", "malformed"), reply("done")])).toEqual(
      open,
    );
  });

  test("is none without a list, or when a saved step's list cannot be read", () => {
    expect(currentTaskList([])).toBeUndefined();
    expect(currentTaskList([user, reply("done")])).toBeUndefined();
    expect(currentTaskList([user, reply("done"), step("no marker")])).toBeUndefined();
  });

  test("outlives a summary and later messages while a task is open", () => {
    const entries = [user, reply("done"), step("[x] a\n[>] b\n[ ] c"), reply("stopped"), reply("done", true)];
    expect(currentTaskList(entries)).toEqual(open);
    expect(currentTaskList([...entries, user, reply("waiting")])).toEqual(open);
  });

  test("once finished, stays until its turn ends, and never comes back", () => {
    const finished = [user, reply("done"), step("[x] a")];
    const list = [{ text: "a", state: "done" as const }];
    expect(currentTaskList([...finished, reply("waiting")])).toEqual(list);
    expect(currentTaskList([...finished, reply("streaming")])).toEqual(list);
    // [>]: The turn compacted itself, then went on.
    expect(currentTaskList([...finished, reply("done", true), reply("waiting")])).toEqual(list);
    expect(currentTaskList(finished)).toBeUndefined();
    expect(currentTaskList([...finished, reply("done")])).toBeUndefined();
    expect(currentTaskList([...finished, reply("done"), reply("streaming", true)])).toBeUndefined();
    expect(currentTaskList([...finished, reply("done"), user, reply("waiting")])).toBeUndefined();
  });
});

describe("taskListText", () => {
  test("writes the list as the model writes it, under a line that says what it is", () => {
    const tasks = [
      { text: "a", state: "done" as const },
      { text: "b", state: "current" as const },
      { text: "c", state: "open" as const },
    ];
    expect(taskListText(tasks)).toBe("Your task list, to keep up to date with update_tasks:\n[x] a\n[>] b\n[ ] c");
  });
});

describe("taskListSetting", () => {
  test("only the user value true turns the task list on", () => {
    expect(taskListSetting({ globalValue: true })).toBe(true);
    expect(taskListSetting({ globalValue: true, workspaceValue: false })).toBe(true);
    for (const value of [{ workspaceValue: true }, { workspaceFolderValue: true }, { globalValue: "true" }, {}]) {
      expect(taskListSetting(value)).toBe(false);
    }
    expect(taskListSetting(undefined)).toBe(false);
  });
});
