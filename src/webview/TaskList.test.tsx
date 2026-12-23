import { describe, expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import type { Task } from "../core/protocol";
import { TaskList } from "./TaskList";

const tasks: Task[] = [
  { text: "Read the parser", state: "done" },
  { text: "Fix the <tag> case", state: "current" },
  { text: "Run the tests", state: "open" },
];
const render = (list: Task[], deciding = false) => renderToStaticMarkup(<TaskList tasks={list} deciding={deciding} />);
const row = (html: string) => html.slice(html.indexOf("<summary"), html.indexOf("</summary>"));

describe("TaskList", () => {
  test("is collapsed to the task in progress and the count of tasks done", () => {
    const html = render(tasks);
    expect(html).toStartWith('<section aria-label="Task list"><details class="task-list"><summary class="task-row">');
    expect(row(html)).toContain(">Fix the &lt;tag&gt; case</span>");
    expect(row(html)).toContain(">1/3 tasks done</span>");
    expect(row(html)).not.toContain("Run the tests");
  });

  test("opened, says each task's state in words, in order", () => {
    const items = [...render(tasks).matchAll(/<li[^>]*>(.*?)<\/li>/g)].map((item) => item[1]!.replace(/<[^>]+>/g, "|"));
    expect(items).toEqual([
      "|Read the parser||done|",
      "|Fix the &lt;tag&gt; case||in progress|",
      "|Run the tests||to do|",
    ]);
  });

  test("without a task in progress shows the next one to do, and says when all are done", () => {
    expect(row(render([tasks[0]!, tasks[2]!]))).toContain(">Run the tests</span>");
    expect(row(render([tasks[0]!]))).toContain(">All tasks are done</span>");
    expect(row(render([tasks[0]!]))).toContain(">1/1 tasks done</span>");
  });

  test("leaves the tab order while a decision or an answer is awaited", () => {
    expect(render(tasks)).not.toContain("tabindex");
    expect(render(tasks, true).match(/<(summary|ol)[^>]* tabindex="-1">/g)).toHaveLength(2);
  });
});
