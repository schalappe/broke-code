import * as l10n from "@vscode/l10n";
import type { Task } from "../core/protocol";

/**
 * The agent's current task list above the message box (ADR 0010), collapsed to the task in progress, else the next one
 * to do, and the count of tasks done; opened, every task with its state in words. Uncontrolled, as the reasoning block:
 * the user's choice holds while the conversation stays shown. `deciding`: an approval or a question is open, so the
 * block leaves the tab order, where Shift+Tab from the message box must reach that request first (DESIGN.md); the
 * pointer still opens it.
 */
export function TaskList({ tasks, deciding }: { tasks: readonly Task[]; deciding: boolean }) {
  const done = tasks.filter((task) => task.state === "done").length;
  const next = tasks.find((task) => task.state === "current") ?? tasks.find((task) => task.state === "open");
  const tabIndex = deciding ? -1 : undefined;
  return (
    <section aria-label={l10n.t("Task list")}>
      <details className="task-list">
        <summary className="task-row" tabIndex={tabIndex}>
          <span className="task-now" title={next?.text}>
            {next?.text ?? l10n.t("All tasks are done")}
          </span>
          <span className="task-state">{l10n.t("{0}/{1} tasks done", done, tasks.length)}</span>
        </summary>
        {/* [>]: The browser puts a list that scrolls in the tab order by itself, so it follows the row. */}
        <ol tabIndex={tabIndex}>
          {tasks.map((task, index) => (
            // biome-ignore lint/suspicious/noArrayIndexKey: two tasks may have the same text, and a row holds no state.
            <li key={index} className={task.state}>
              <span className="task-text">{task.text}</span>
              <span className="task-state">{describeState(task.state)}</span>
            </li>
          ))}
        </ol>
      </details>
    </section>
  );
}

function describeState(state: Task["state"]): string {
  switch (state) {
    case "open":
      return l10n.t("to do");
    case "current":
      return l10n.t("in progress");
    case "done":
      return l10n.t("done");
  }
}
