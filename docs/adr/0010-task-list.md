---
status: accepted
---

# The agent may keep a task list, resent at the end of each request of a turn, behind an experimental setting

Requested by the maintainer (schalappe) on 2026-12-23.

On a long task a small model loses track of what it has done and what is left. The paper arXiv 2609.20804 gave models
a persistent plan and measured the tasks solved: a 30B model went from 13.6% to 25.2%, at about 4.5 times the cost,
and a 120B model gained nothing. Those figures come from other models and another harness than ours, and nothing here
has been measured, so they are a reason to try the idea, not a result to expect.

## Decision

- **An experimental user setting, `brokeCode.taskList`, default off.** Read from the user value only, once per send. On,
  the tool `update_tasks` is offered in every mode, Plan included (amends ADR 0005): it changes no file and asks nothing.
  Off, the system prompt and every request are those without it, byte for byte, even in a conversation that holds a
  list.
- **The name is "task list".** Never a plan: Plan is a mode, and a plan is the answer a Plan turn gives.
- **One argument, the whole list, one task per line** (`[ ]`, `[>]`, `[x]`). A call replaces the list. Text lines are
  what a small model writes reliably in a body tool call (ADR 0001), and a whole list needs no task ids to keep in
  step. A refused list says how to fix it, and the list before it stays.
- **Derived, never stored apart.** The current list is that of the latest `ok` `update_tasks` step, wherever a summary
  starts the history sent. The record stays at version 2, with no new field (ADR 0003). A finished list is dropped once
  the turn that finished it ends.
- **Sent at the end of the last message, for that request only.** The messages before the last go again unchanged, so
  the provider's prompt cache keeps its prefix. In a native request (ADR 0009) that ends with a `tool` message, the list
  ends that message's text: some chat templates refuse a `user` message right after a tool result.
- **Not callable from a script** (extends ADR 0008's list): the list is read from the steps of the model's own replies.
  `run_script`'s description names `update_tasks` as not callable only in a send that offers it.

## Considered options

- **On by default, or by model size.** Rejected without a measurement on our models: the paper's cost is high, and its
  gain vanished on the larger model.
- **The list in the system prompt.** Rejected: each update would change the start of the request and lose the whole
  prompt cache.
- **Add, update, and remove operations on tasks.** Rejected: more tools or arguments for a small model to get wrong.

## Consequences

- Each update costs a reply and a tool step toward `brokeCode.maxToolSteps`, and each request of a turn grows by the list,
  at most 20 tasks of 200 characters.
- `bun run eval --task-list` offers the tool in the bench. No run was made: whether it helps our models is open, and the
  setting stays off by default until one shows a gain (`docs/eval.md`).
