---
name: broke-code chat panel
description: >-
  The design rules of the broke-code chat panel, a VS Code webview in twinny's minimal manner. Written from the
  shipped stylesheet, src/webview/styles.css, which is the source of truth for every value.
typography:
  body:
    fontFamily: var(--vscode-font-family)
    fontSize: var(--vscode-font-size)
    lineHeight: 1.5
  small:
    fontFamily: var(--vscode-font-family)
    fontSize: calc(var(--vscode-font-size) - 1px)
  smallest:
    fontFamily: var(--vscode-font-family)
    fontSize: calc(var(--vscode-font-size) - 2px)
  code:
    fontFamily: var(--vscode-editor-font-family)
    fontSize: calc(var(--vscode-font-size) - 1px)
rounded:
  sm: 4px
  md: 6px
  lg: 10px
spacing:
  "1": 2px
  "2": 4px
  "3": 8px
  "4": 12px
  "5": 24px
---

# Design System: broke-code chat panel

## Overview

The chat panel is a tool people work in all day, in the VS Code side bar, beside their code. It follows
[twinny](https://github.com/twinnydotdev/twinny)'s minimal look: the user's message is a block, the reply runs flush
on the panel, whitespace separates the turns, and greys do most of the work. Three things stand out of the greys
(maintainer decision, 2026-11-12): the latest user message, in the theme's button colors; the thread, a drawn line
that carries the agent's tool steps as nodes; and the decision block, drawn in negative. It must look native in any
VS Code theme, so it owns no color: every color comes from the active theme.

The stylesheet has two layers. The token layer (`--bc-*` custom properties on `:root`) comes first and is the only
place that reads a `--vscode-*` variable; every rule after it reads tokens only. A new screen follows the same
order: pick tokens first, and add a token, under a name that says its role, only when no existing one says what you
mean. To check that no rule reaches past the token layer:

```sh
awk 'f; /^}/{f=1}' src/webview/styles.css | rg 'var\(--vscode'
```

It must print nothing (the first `}` of the file closes the token layer).

Constraints that shape everything here:

- The webview's Content Security Policy allows the bundled stylesheet only. An inline `style` attribute does nothing;
  all styling goes through classes.
- No icon font, no component kit, no Tailwind. Marks (chevron, dot, file, folder, problems, diff, and selection
  markers, the rule before a turn ending) are drawn in CSS from borders and backgrounds.
- The frontmatter above lists the type, radius, and spacing tokens. It lists no color, because no color has a fixed
  value: see "Colors".

## Colors

Every color is a `--vscode-*` theme variable, used directly or through `color-mix()` of such variables. The only
literal color is `transparent`. No hex value, no `rgb()`, no named color. To check:

```sh
rg -n '#[0-9a-fA-F]{3,8}\b|\b(rgba?|hsla?|oklch|oklab|lab|lch|hwb)\(' src/webview/styles.css
```

It must print nothing.

### Neutral

| Token | Value | Use |
| --- | --- | --- |
| `--bc-bg` | `--vscode-sideBar-background` | The panel. |
| `--bc-fg` | `--vscode-foreground` | Text people read. |
| `--bc-fg-dim` | 72% of the foreground (88% in high contrast) | Secondary text and the drawn marks. 72% keeps 4.5:1 on the default light and dark themes. |
| `--bc-rule` | 16% of the foreground | Hairlines. |
| `--bc-fill` | 6% of the foreground | A surface a shade off the panel: a code block, inline code, a command, a queued message. |
| `--bc-fill-strong` | 11% of the foreground | One step stronger: chips, a hovered or pressed secondary button. |

### Role tokens

Each takes the color the theme gives that exact job, so a button is the theme's button and a link the theme's link.

| Token | Theme variable (then its fallback) | Use |
| --- | --- | --- |
| `--bc-field-fg`, `--bc-field-bg` | `input.foreground`, `input.background` | Inputs and the message box. |
| `--bc-field-border` | `input.border`, then `--bc-line` | Their border. |
| `--bc-field-placeholder` | `input.placeholderForeground`, then `--bc-fg-dim` | Placeholder text. |
| `--bc-caret` | `editorCursor.foreground`, then `--bc-fg` | The text caret. |
| `--bc-select-fg`, `--bc-select-bg`, `--bc-select-border` | `dropdown.foreground`, `.background`, `.border` (then `--bc-line`) | The pickers. |
| `--bc-button-fg`, `--bc-button-bg`, `--bc-button-bg-hover` | `button.foreground`, `.background`, `.hoverBackground` | The primary button. |
| `--bc-button-border` | `button.border`, then `--bc-edge` | Its border. |
| `--bc-button-border-hover` | `contrastActiveBorder`, then `--bc-button-border` | Its border when hovered. |
| `--bc-accent-line` | `button.background`, then `--bc-edge` | The outline of an earlier user message. The latest one takes the button tokens themselves. |
| `--bc-accent-chip` | 45% of `button.foreground` | The outline of a chip on the latest user message, which has no fill of its own. |
| `--bc-tool` | `textLink.foreground` | A tool's name on the thread. Not a link: its row opens, and the name is also in the editor font, weight 600. |
| `--bc-inverse-well`, `--bc-inverse-hover`, `--bc-inverse-line` | 14%, 16%, and 45% of `sideBar.background` | On the decision block, drawn in negative: the command's ground, a hovered Reject or option, their border. |
| `--bc-inverse-button-hover` | 86% of `sideBar.background` over the foreground | The hovered Accept, Run, or Answer on the decision block. |
| `--bc-inverse-dim` | 72% of `sideBar.background` | Secondary text on the decision block: the reason field's placeholder. |
| `--bc-slider` | `scrollbarSlider.background`, then `--bc-line` | The thin bar of a block that scrolls sideways. |
| `--bc-link`, `--bc-link-active` | `textLink.foreground`, `textLink.activeForeground` | Links, always underlined, so color is never the only cue. |
| `--bc-code-fg` | `textPreformat.foreground`, then `--bc-fg` | Inline code. |
| `--bc-error`, `--bc-warning` | 60% of `errorForeground` over the foreground; `editorWarning.foreground` | Status text and marks. The error color is drawn toward the foreground, since Light Modern's own fell to 3.2:1 as small text on the panel. |
| `--bc-error-fill`, `--bc-warning-fill` | `inputValidation.errorBackground`, `.warningBackground` | The fill of an error or a warning block. |
| `--bc-error-edge`, `--bc-warning-edge` | `contrastBorder`, then `inputValidation.errorBorder` or `.warningBorder` | Its border. |
| `--bc-error-edge-soft` | `contrastBorder`, then 55% of `errorForeground` | The border of a failed chip. |
| `--bc-error-text`, `--bc-warning-text` | `--bc-fg`; the status color in high contrast | The text of an error or a warning block. |
| `--bc-row-hover` | `list.hoverBackground`, then `--bc-fill` | A hovered row of a menu or of History. |
| `--bc-row-current` | `list.inactiveSelectionBackground`, then `--bc-fill-strong` | The current History row. |
| `--bc-row-selected`, `--bc-row-selected-fg` | `list.activeSelectionBackground` (then `--bc-fill-strong`), `list.activeSelectionForeground` (then `--bc-menu-fg`) | The highlighted menu row. |
| `--bc-menu-fg`, `--bc-menu-bg` | `quickInput.foreground` (then `--bc-fg`), `quickInput.background` (then `editorWidget.background`) | The `@` and `/` menus. |
| `--bc-menu-border` | `contrastBorder`, then `widget.border`, then `--bc-rule` | Their border. |
| `--bc-shadow` | `widget.shadow` | Their shadow. |
| `--bc-focus` | `focusBorder` | The focus ring only. |
| `--bc-line-active` | `contrastActiveBorder`, then `--bc-rule` | The border of a hovered or pressed secondary button. |

A theme variable is written `--vscode-` plus its name with `.` turned into `-` (`input.border` is
`--vscode-input-border`).

### The high-contrast rule

Surfaces are set apart by a fill, never by a line drawn around them. A high-contrast theme flattens those fills: its
button, input, selection, code block, and validation backgrounds equal the panel or have no value. Only a
high-contrast theme defines `--vscode-contrastBorder` and `--vscode-contrastActiveBorder`. So:

- `--bc-edge` is `var(--vscode-contrastBorder, transparent)`. Every filled surface carries
  `border: 1px solid var(--bc-edge)`: invisible in light and dark themes, a visible boundary in high contrast. This
  covers code blocks (the frame of a block, its actions laid over it), command blocks, chips, buttons, and the warning
  and error blocks. The user's message takes the button's border (`--bc-button-border`), which is the contrast
  border there; a high-contrast theme whose button has no fill shows the latest message and the earlier ones alike,
  as outlined blocks, which is accepted: the difference is emphasis, not a state. The pickers and the header's
  buttons, quiet text elsewhere, carry `--bc-edge` too.
- `--bc-edge-active` is `var(--vscode-contrastActiveBorder, transparent)`. The highlighted menu row and the current
  History row carry it as a solid outline; a hovered row, as a dashed one.
- `--bc-line` is `var(--vscode-contrastBorder, var(--bc-rule))`: a line that is drawn in every theme (a secondary
  button, the decision block, a rule) becomes the contrast border in high contrast.
- In high contrast an error and a warning block share the same border and no fill, so their text takes the status
  color (`--bc-error-text`, `--bc-warning-text`); elsewhere the fill says it and the text stays the foreground.

Two controls are buttons in the markup and not to the eye, so they get no box, in high contrast either (maintainer
decision): a link button (`button.link`), which is underlined at rest in every theme, and a History row's title
(`button.history-open`), which is told apart by its row: title over date, Delete at the right. A History row takes
`--bc-edge-active` when hovered (dashed) and when its title has the keyboard focus (solid), as the current row does
at rest.

The rule needs no theme class: it follows the variables, so it holds in High Contrast Light and in any theme that
defines the contrast borders. Anything new that is a block, a button, or a selected row takes one of the three
tokens.

## Typography

Two faces, both the user's own:

- The VS Code UI font (`--bc-font`) for everything people read: messages, replies, labels, buttons, statuses.
- The editor font (`--bc-mono`) for what is code: code blocks, inline code, paths, commands, tool names and
  arguments, menu rows (a path or a command name), chip paths.

Sizes derive from `--vscode-font-size`, so the panel follows the user's setting: `--bc-fs` (body), `--bc-fs-sm` (one
pixel down: tool steps, reasoning, notices, menus, header buttons), `--bc-fs-xs` (two down: usage, dates, step
statuses, chips). Code is set at `--bc-fs-mono`, one pixel down, because the editor font runs large beside the UI
font. Line height is 1.5. Markdown headings step by one pixel (`h1` +3, `h2` +2, `h3` +1), weight 600; emphasis comes
from weight, not from size or color. Numbers that change in place (usage, dates) use tabular figures.

## Layout

One column, at the side bar's width; nothing scrolls sideways. The panel has 12px of side padding and an 8px gap
between its regions: header, notices, the conversation (or History in its place), the message box.

- Spacing (padding, gap, margin) comes from the `--bc-space-*` scale: 2, 4, 8, 12, 24. Tight inside a group, wider
  between groups. Four kinds of length are not spacing and stay off the scale: a line (every border, rule, and
  outline is 1px, and the menu is pulled 1px over the message box's border); the focus ring's offset (see "Keyboard
  and focus"); the size tokens, `--bc-row` (22px, the least height of a one-line row), `--bc-mark` (6px, a chevron
  drawn in CSS), `--bc-thread-indent` (20px, the indent of what sits on the thread), `--bc-node` (7px, a node) and
  `--bc-node-solid` (9px, the decision block's node), with the file and folder markers sized in `em`; and Markdown's
  vertical rhythm, set in `em` so it follows the text size.
- Whitespace separates turns: 12px between entries, 8px more above a user's message; the replies and tool steps of
  one turn sit 4px apart, and so do a folded turn's row and its final reply. Opened, the fold lays its entries out in
  a column of its own with the same spacing, 4px under its row.
- Long content never widens the panel: a path or a title on one line is cut with an ellipsis, and a step row's path
  keeps ten characters at least, its status going to a line of its own at the right instead, while the chevron of a
  row that opens stays at the right end of the first line; a Changed files path
  wraps only between its folder and file names, each atomic (`.path-segment`), and keeps its longest name whole, "created"
  and the counts going under it when they do not fit; inside a name only when one is wider than the row; a message, a command, and a chip wrap anywhere; a folded turn's row wraps between words; a code block, a step result, and a table scroll
  inside themselves.
- The header is a running head over one rule (`--bc-line`): the pickers take the first line whole, since a model id
  is long and the one thing to read there: the model takes the room and the provider shrinks to what is left; with
  one provider there is no provider picker. The reasoning effort is in the message box, beside the mode. Each keeps room for its native
  chevron at the right (`--bc-chevron`), so it never covers the name. The usage, Set context size after it when the
  model's size is unknown, and the buttons follow on the next line, wrapping when the panel is narrow. The unknown size is said in that link's tooltip, not in a line of its own, since a service that never
  reports its size would keep such a line on screen for good. From three quarters of the context size on, and
  whenever the next request fills the context, the usage takes the full foreground in weight 600 (`.usage.nearly-full`):
  its share is in words beside it, so the weight is never the only cue, and the warning color would fall under 4.5:1 on
  a light panel at that size.
- The conversation keeps 4px of side padding inside its scroll box, so a focus ring on a row at its edge is not
  clipped.
- Every scroll box of the panel (the conversation, History, a menu, the queue, a command block) shows the webview's
  10px scrollbar in the theme's slider color, in a lane of its own at the box's right: nothing sits under it, whatever
  the system's scroll bar setting. The webview's default style sets `scrollbar-color` on `html`, which turns that bar
  off for an overlay or native one, so the panel sets it back to `auto`. Content gets 10px narrower once a box starts
  to scroll; no lane is kept before that. The blocks with a thin bar of their own keep it (see "Components").
- The conversation follows its bottom while the user is there (within 24px of it) and stays where it is once they
  scroll up; a message they send brings them back to the bottom. Scrolled up, one sticky row at the bottom of the view
  (`.jump-row`) says "Jump to latest", dim, quiet like the header's buttons, on the panel's opaque ground with an 8px
  fade above it; while the reply waits on the user it says what it waits on, in the full foreground, weight 600, edged
  in the foreground, since the turn holds until they act. When a turn ends and folds while they are scrolled up, the turn's question row (the user's message above
  the fold) stays at the same place on screen. Nothing above that row changes, so the view need not move: the
  browser's own scroll anchoring is off (`overflow-anchor: none`), since it would re-anchor on the final reply or on a
  step that vanished into the fold and move the view. Known limit: when the fold leaves too little content under the
  view, the browser lowers the scroll position to its new maximum and the row moves down; nothing can avoid it.

## Elevation & Depth

Flat. Depth comes from fills, not shadows. The one shadow belongs to the `@` and `/` menus, which overlay the
conversation: 4px down, 12px of blur, in `--bc-shadow`.

## Shapes

Three radii: 4px for controls and small tokens (buttons, fields, chips, inline code, menu rows), 6px for blocks (code
blocks, alerts, the decision block, the menu, History rows), 10px for the two large blocks (the message box, a
user's message). Borders and rules are 1px. No colored side stripe. The file and folder markers (`.kind`) round their
1px corners to read as a page at 0.7em: a drawing, not a radius of the scale.

## Components

### Buttons

- Primary (Send, Stop, Set API key, Add provider in the empty state): the theme's button colors. At most one per region. In the
  conversation, only the decision block has one, Accept, Run, or Answer, drawn in negative like its block (see "The
  decision block"). While a reply is in flight, Stop is the message box's primary button
  and Send, which then queues, is secondary.
- Header (New chat, History): secondary buttons shown as quiet text, dim and without a drawn box (`--bc-edge` only),
  until hovered, focused, or pressed, when they take the secondary look. The pickers follow the same rule: dim
  text on the panel, one size down, their border back on hover and focus. Disabled during a reply, the model picker keeps that dim
  and drops the half opacity, since the model id is what the user reads there.
- Secondary (New chat, History, Delete, Reject, Always run, a question's options, Retry, Add provider under the skipped providers, a queued message's
  Send now, Edit, and Remove, the turn's Retry, Retry anyway, Cancel, Continue, "Implement in ... mode", and Undo changes, the last message's Edit and the Cancel of its mark): a hairline box on the panel (`--bc-line`), the foreground as
  text; `--bc-fill-strong` when hovered or pressed (`aria-expanded="true"`).
- Link (Open provider settings, Show change): the link color, underlined; on the decision block, the block's text
  color, since the theme's link color is drawn for the panel's ground. Set context size is configuration, not news:
  dim like the usage, with a dotted underline, the link color only when hovered or focused.
- Code block action (Copy, Insert at cursor): a secondary button two pixels down (`--bc-fs-xs`), at least a row high
  (`--bc-row`). Never primary, so the decision block keeps the conversation's one primary button. Copy shows its
  outcome, "Copied" or "Copy failed", in place of its label for about two seconds. They sit on the panel's opaque
  ground (`--bc-bg`), so code under them never shows through, and are not selectable.
- Quote: a secondary button in a row of its own (`.quote-row`) directly under an answer's Markdown, 4px under it (2px
  under the narration before a call), shown while text of that answer is selected. The row is not selectable. No room
  is kept for it, a written exception to the rule that a revealed control keeps its room, which covers controls
  revealed on hover: a row kept under every answer would cost more than the one-row move.
- Disabled: half opacity. A disabled primary button also drops the theme's button fill for the secondary hairline box
  (`--bc-line`, the foreground as text), so a Send that cannot act never reads as the region's live action at rest. Header and History buttons are one size down.

### Fields

Inputs and selects use the theme's input and dropdown colors, a 1px border, radius 4px. The message box, the mode
selector, and Send (then Stop, while a reply is in flight) share one large rounded field (radius 10px): the text area
on its own line, then the selector at the left and the buttons at the right. The field's border takes the focus color while the text area has
focus.

The mode selector is a native select one size down (`--bc-fs-sm`), "Ask", "Auto-edit", or "Plan", its tooltip saying
what the mode does. Away from Ask, the same sentence also shows as a dim line one size down (`--bc-fs-xs`) at the end of
the composer's field, on its own row, and describes the selector (`aria-describedby`): a mode that writes without
asking, or never writes, is never only a word in a selector. It shows the mode the host holds (Plan from the workspace, the others from the setting): a pick
shows only once the host has applied it, and a failed write leaves it as it was, with the error in a notification. Disabled (half opacity) while a reply is in flight, like the
pickers, and while a mode change is being written, when Send is disabled too (Enter sends nothing). The reasoning
effort picker follows it, drawn the same way: both set the next turn, so the header keeps its line for the model.

### Task list

Above the message box, outside its field, before the context's notice: one block (`.task-list`) on `--bc-fill` with
`--bc-edge`, radius 6px, one size down, only while there is a current list. Closed, one row: the task in progress, else
the next one to do, cut to one line with an ellipsis (its tooltip holds it whole), then "2/5 tasks done" in dim text, then
the chevron. Opened, a 1px rule, then every task in order, wrapped, its state in words at the right ("to do", "in
progress", "done"): the task in progress is in weight 600 and a done one is dim, never the only cue. Past 20% of the
panel's height the tasks scroll in their own box.

### Queued messages

Under the message box, outside its field: one row per queued message, in order, on `--bc-fill` with `--bc-edge`,
radius 6px, one size down. The text is cut to one line with an ellipsis (its tooltip holds it whole), then Edit and
Remove at the right; below 340px the text takes up to two lines of its own, then an ellipsis, and the buttons wrap
under it at the right, since three buttons beside it left a few letters; while the queue is paused, the first row leads its actions with Send now, disabled when Send
would not act. Above the rows, a notice line says the queue is paused, why, and that Send now sends the next message, when no reply
is in flight, and another
"The queue is full: 10 messages at most." at the cap. Nothing went wrong in either case, so no block. Past about three
rows (20% of the panel's height) the rows scroll in their own box, and the conversation keeps a third of the panel at
least, so a long queue never pushes a waiting decision out of view.

### The conversation

- User message: radius 10px, full width. The latest one of the conversation is a block in the theme's button colors
  (`--bc-button-fg` on `--bc-button-bg`); a message a later one follows (`.earlier`) keeps only their outline
  (`--bc-accent-line`) on the panel, its text in the foreground, so the question in progress is the one filled block.
  Its chips sit under the text: a path in the editor font on `--bc-fill-strong`, then its status in dim text; a
  failed chip is drawn in the error color. On the latest message a chip has no fill, so its text keeps the message's
  contrast, and is outlined in a tint of the text (`--bc-accent-chip`), with its status and marker in that text's color. A failed chip takes the panel's ground back, where
  its error color reads; a neutral one keeps the message's text color and no fill, its edge dashed, so it is quieter
  than an attached chip, never louder. When a chip runs out of width, its status wraps under the path, so a short path
  such as `@problems` never breaks. A chip that found
  nothing to attach without failing (`@problems` with no error or warning, `@diff` with no change) is neutral: no fill
  and dim text, its edge kept for high contrast, its status in words. A `@diff` whose source is absent or off (no
  repository, git not available) is failed, not neutral, and so is a partial `@diff`, some folders read and some
  failed: its status gives the line count then the failed folders ("9 lines, 1 folder failed"). The kind marker of `@problems` is a ring; of `@diff`, a box
  with a thick left edge, a change bar. A `@selection` chip's status leads with the file and line range ("src/app.ts
  10-12, 3 lines"); its kind marker is a pair of brackets (side borders only), and with no active editor, an empty
  selection, or a file outside the workspace it is a failed chip.
- Reply: Markdown flush on the panel, inside `.answer`, the only place the Markdown rules apply.
- A tool step the user rejected says "rejected by you" in the full foreground (`.step-status.rejected`), on an ordinary
  node: the user's own decision is not a failure, so it never takes the error color, but the reply after it may claim
  the change was made, so it is not dim either. An answered question's row says "you answered". The reason typed, or
  the answer given, is the user's own words: a small dim line of its own under the row (`.step-note`), shown open or
  closed, wrapped, never cut, so a long one never pushes the row past the panel. In a row, the argument gives way
  before the status (`.step-arg` shrinks first), so a status is cut last. A block of code or a step result that scrolls sideways
  shows a thin bar in the theme's slider color.
- The decision block's Accept or Run and Reject name their keys, ⌘Enter and ⌘Backspace, in their tooltip, and a dim
  line under them in `--bc-inverse-dim`, one size down, says them in words (`.approval-keys`, hidden from screen
  readers, which read `aria-keyshortcuts`): a tooltip is never seen from the keyboard.
- Code block of a reply: once its text is final, its frame (`.code-block`: `--bc-fill`, `--bc-edge`, radius 6px)
  holds the code, which scrolls inside itself, with Copy and Insert at cursor (`.code-actions`) laid over its top right
  corner, 4px in. They take no room, so a block at rest is its code alone. A block still growing renders as a bare
  code block, without them. Tables are bordered in `--bc-line`, their head cells on `--bc-fill` in weight 600, cells
  at least 6em wide with tabular figures, so a wide table scrolls rather than breaking its words; a task list's boxes
  take the marker's place, drawn in CSS (the browser greys a disabled box whatever its accent): an outline in the dim
  foreground, filled with the button color and a check mark in the button's text color when ticked.
- Quote under a reply: its row sits between the answer's Markdown and the reply's tool step or decision block, so the
  tool step moves down by one row while it shows.
- The thread: a reply that holds a tool step, and a folded turn, sit 20px in, beside one drawn 1px line
  (`--bc-line`) that runs from one to the next. Each row that opens is a node on it, a 7px ring filled with the
  panel's color: plain for a tool step, dotted for reasoning, a double ring for a folded turn, in the error color for
  a failed step (its status says so in words). What the agent says before a call is narration: small and dim. A call
  the parser could not read shows in that narration as the model wrote it (`.malformed-block`): the code block's frame,
  the editor font, its line breaks kept, wrapping instead of scrolling. A
  reply without a step, the turn's answer, leaves the thread and runs flush at full size. Opened, a fold's entries
  move back onto the line.
- A row that opens (reasoning, a tool step, a folded turn) ends with its chevron, turned down once open.
- Reasoning: a small dim row; opened, its text sits behind a 1px rule. On the thread only when its reply holds a
  step.
- Tool step: one small dim line: tool name (`--bc-tool`), main argument (a `read_file` range after its path, `big.log 2001-`), status at the right, then the chevron. The chevron stays at the right end of the row's first line, in one
  column with the other rows' chevrons, when the status goes to a line of its own under it. It opens to its result in a
  code block. A command shows whole in a block under its line. A failed status is in the error color. A write that
  "Undo changes" put back says so first in its status, in words ("undone, ok, 1 line"), in the default look: nothing
  failed, and the line count stays the result's.
- A call without a result has no chevron: its node is filled and breathing while it runs, hollow when it ended with
  no result.
- A script (Code Mode): its row is a tool step's, `run_script` then its size, "12 lines", opening to the code in the
  editor font like a result. The rows of the calls it made follow it, one level in (`.script-steps`, 12px), each an
  ordinary step row whose node stays on the thread; then the decision block, labelled from the call that waits, or
  the script's result row. No new color, mark, or block.
- Folded turn: an ended turn's steps and intermediate replies under one small dim row, a double-ring node on the
  thread, between the user's message and the final reply: what the steps did, "Read 3 files, changed 1 file, ran 1
  command, 1 failed", the counts in words, never in color alone, a path counted once after a lexical cleanup (`a.ts` and
  `./a.ts` are one file); it wraps, never cut. The failed steps come last, apart (`.fold-failed`), in the error color
  and naming each tool that failed ("2 failed (run_command, edit_file)"), and the row's double ring takes the error
  color too (`.turn-fold-row.failed`), since the final reply may claim a success a failed step contradicts. Closed when the turn ends; opened, the entries show exactly as they
  rendered before. Its rules use the child combinator (`.turn-fold > summary`), so the reasoning and step rows inside
  keep their own chevrons.
- Summary (`/compact`): its reply sits under a separator (`.summary-separator`), small dim words between two 1px
  rules in `--bc-line` that run across the conversation: "Summarizing the conversation…" while it streams, then
  "Conversation summarized" ("Conversation summarized automatically" for one an agent turn ran itself), or
  "Conversation not summarized" when it failed, stopped, halted, or came back empty. A summary is never folded, and the
  turn before it folds by the usual rule.
- The turn's actions (`.turn-actions`): one row of secondary buttons after how the turn ended, wrapping when narrow:
  under the last turn's reply, Retry (after "Implement in ... mode", below, when it shows), then Continue when the turn was stopped or halted on anything but a
  full context, both disabled when Send would not act; then, while Plan is on and the conversation ends on its
  final answer, "Implement in Ask mode" or "Implement in Auto-edit mode" leads the row, before Retry, in weight 600
  (`.next-step`), since carrying the plan out is the step the user came for, named after the mode the setting holds
  and disabled like Retry (secondary still: only the decision block has a primary button); then, under the last reply of
  the turn whose writes are held, "Undo changes", followed by the small dim hint "Commands this turn ran are not listed or undone." when the
  turn ran one.
  None shows while a reply is in flight, so nothing sits between an approval's controls and the message box. When
  Retry would leave written files or run commands behind, its first click asks: a line of its own above the buttons
  (`.retry-warning`, one size down, in the full foreground, since it asks before acting) says Retry does not revert
  them and that Undo changes gets the files back, the same button reads "Retry anyway", and Cancel follows it. Not a
  modal: the question sits where the user clicked.
- Edit: under the last user message, at its right and 4px below it (`.user-actions`), a quiet secondary button like
  the header's (one size down, dim text, `--bc-edge`), so it never outweighs the answer, shown
  where Retry is and disabled when Send would not act. A click fills the message box and marks the last turn: that
  message and everything after it sit in one group (`.replacing`) under a line of their own (`.replacing-head`): the
  words "Sending replaces this message and its replies.", one size down in the full foreground, since they say what
  Send will do, plus Retry's warning about the files and commands not reverted when it applies, then Cancel at the
  right, wrapping when narrow. The entries are not dimmed, in any theme: faded text
  falls under 4.5:1, and the line says it. Edit goes while the mark shows. Not a modal: Send is the consent.
- Undo changes' outcome: the last undo's outcome sits under the reply it undid (`.undo-outcome`), in
  words, one line per file with its path, status, and reason, each path (and a temporary file left behind) in the
  editor font (`.undo-path`) and the rest in the UI font: a notice ("Changes undone.") when every file is back, a
  warning block when some or all were skipped ("Some changes were not undone. …", "No change was undone. …"), since
  those files stay changed until the next click, and an error block (`.undo-outcome.failed`: the error fill, edge, and
  text) when the undo failed unexpectedly, its cause in the editor font, then the files put back before it. The
  outcome comes before the button, so the button stays last.
- Changed files: under the last reply of the turn whose writes are held, exactly when "Undo changes" shows, before the
  undo's outcome and the actions row, always open, no fold (`.changed-files`). A small dim head, "Changed files", then
  one row per file, in the order of its first write: each row a full-width button with no box (`button.changed-file`),
  its path in the editor font (`.changed-path`), "created" or "edited" in dim text (`.changed-kind`), and the counts
  `+2 −1` at the right in the editor font, dim, with tabular figures (`.changed-counts`), the change in signs and
  numbers, never in color. A row takes the list's hover fill (`--bc-row-hover`, `--bc-edge-active` in high contrast)
  and the focus ring inside its edge; a click opens the file's diff in the editor and moves no focus in the panel.
- No longer sent: the entries before the summary the history starts at sit in one group (`.unsent`), under one
  small dim line that says so in words ("Earlier messages are no longer sent to the model: the summary below replaces
  them."). They are not dimmed, in any theme (maintainer decision, 2026-11-13): at 60% opacity body text fell to about
  3:1 and dim text to about 2.3:1 on Default Light Modern, and the user rereads these entries. The line and the
  summary separator under them carry the state. After an automatic summary, the turn's message its request quotes
  stays in the group (`.still-sent`), followed by its own small dim line, "Still sent with the summary".

### The decision block

The call that waits for the user and its controls share one block drawn in negative (`.decision`): the foreground
as its ground, the panel's color as its text. It is the one element of the conversation that asks for attention,
and the thread ends on its solid 9px node. "Waiting for your decision" is in weight 600, and the row wraps so the
path or command is never cut. Under it, for a write: its line counts (`+N −M`, in the editor font) and Show change,
a link in the block's text color that brings the diff back, on a line of their own; then one line with the reason
field, a compact row one size down, taking the room left, and Accept or Run and Reject after it; below about 300px the
buttons wrap under the field. A command may also offer Always run, outlined like Reject and before Run, its tooltip
saying what it does; it has no key, and the three buttons wrap when they do not fit one line. The field never outweighs Accept: it has no fill, an outline in `--bc-inverse-line` like
Reject's, the block's text color, its placeholder in `--bc-inverse-dim`, and its focus ring in the panel's color. No
key in it decides, Enter included. On this block Accept or Run is the panel's own ground with the foreground as text, weight 600, since the
theme's button color is not chosen for this ground and a high-contrast theme gives it no fill; Reject is outlined in
the panel's color. A focus ring on its buttons is the panel's color.

A question of the agent (`ask_user`) uses the same block, since it holds the turn the same way: the row says "waiting
for your answer", then the question in full with its line breaks (`.question-text`), text in backticks as inline code
on the block's well (`--bc-inverse-well`, the editor font, the block's text color), one button per option, each on
its own line at the block's width, outlined in the panel's color like Reject and wrapping when long
(`.question-option`), then the answer field, in the theme's input colors, with Answer after it on the same line.
Answer is the block's primary button, drawn like Accept, and is disabled, at half opacity, while the field is blank.

### Menus and History

- The `@` and `/` menus overlay the conversation above the message box. In the `/` menu, the first skill under the
  built-in commands carries a small dim heading, "Skills", over a 1px rule in `--bc-line` (`.menu-group`): seen, not
  read (`aria-hidden`), since each row's description says what it is. The highlighted row takes the theme's active
  selection, or `--bc-fill-strong` where the theme has none, and `--bc-edge-active` in high contrast.
- History: the search field ("Search conversations") on top, at full width, then one row per conversation, title over
  date, Delete at the right. The title takes two lines at most, then an ellipsis; the date line says the time and how
  many messages the conversation holds ("· 3 messages"), so two rows with one title tell apart: quiet like the header's buttons, shown only on the row the pointer or the focus is on
  (opacity, so it stays in the tab order), so the titles lead. Its first click asks: the same button reads "Confirm
  delete" and Cancel follows it, both shown, since a delete cannot be undone. A row found by its messages only carries its excerpt between title and date: one line,
  dim, one size down, cut with an ellipsis, plain text without a highlight. Only the rows scroll; the field stays in
  place. The current row has a fill, a title in weight 600, and `--bc-edge-active` in high contrast. With no
  conversation saved, History shows its empty line and no field; with no row left, "No match" as one dim centered
  line under the field, or "Searching…" in its place, in the Loading look, while a content search is awaited. The
  count of conversations that could not be searched is a warning block between the field and the rows.

### States

Each kind of state has one look, distinct from the others at a glance:

| State | Look |
| --- | --- |
| Loading (waiting for the reply or for a rate limit to reset, thinking, tool running, models loading, History's "Searching…", text still streaming) | Dim steady text; a line of its own leads with a dot that breathes; while an answer's text arrives, the dot alone breathes on a line after it (`.streaming-mark`, not read aloud); and a running step's node breathes. The pickers and the mode selector are disabled. While a mode change is being written, the mode selector and Send are disabled, with no other sign: the write takes a moment. While an undo runs, its button reads "Undoing changes…" and is disabled, and so is Send. |
| Empty (no provider, new conversation, empty History, no History row left by the search) | One dim line, centered in the room it has; a link under it when there is something to do. No provider: a second dim line says what a provider is (an OpenAI-compatible service, its base URL, a key if it asks for one), then Add provider (primary) and the Open provider settings link side by side under it. |
| Notice (older tool results left out of the next request, the queue paused or full, an undo that put every file back) | One small dim line, wrapped to avoid a lone last word (`text-wrap: pretty`). Nothing went wrong, so no block. The left-out count sits over the message box, before the nearly-full sentence when both apply, so the context speaks in one place. An unknown context size is the header's Set context size link instead. |
| Warning (skipped providers and skills, an undo that skipped files, conversations History could not search, a full context) | A block on the theme's warning fill; under skipped providers, Add provider (secondary) below the block, only while a valid provider exists: without one, the empty state's Add provider is the panel's only one. |
| Error (models unavailable, failed reply, storage and listing problems, an undo that failed unexpectedly) | A block on the theme's error fill: the message, its technical detail in the editor font and the block's own text color (a dim tint fell under 4.5:1 on the light error fill), then its actions. Open provider settings is a link there, as everywhere, offered where the fix is a setting: a
certificate, a CA file, or an unreachable provider, whose message names the base URL, the network or VPN, and
`http.proxy`. |
| Failed step or chip | The error color on the status text; no block. |
| Waiting for a decision or an answer | The decision block, in negative, on the thread's solid node. |
| Turn ending on a check command that did not pass | The turn ending's short rule and small text, the text in the error color (`.mark.check-failed`): the answer above may claim success. |
| Turn ending (Stopped, halted) | A short rule, then small dim text, a halt on a full context included: it is a past ending, and the warning over the message box says while the context is still full, so it shows once. Over the message box, one warning line, "The conversation fills the model's context.", with "Summarize (/compact)" under it, secondary (`.warning.context-full`); New chat stays in the header only. From three quarters of the size, one notice line there points at `/compact`. |
| Folded turn (an ended turn of two steps or more) | One small dim row on a double-ring node: what the steps did ("Read 3 files, changed 1 file, ran 1 command"), "N steps" for a fold of other steps only, then the failed and rejected counts in words, then the chevron; it wraps, never cut. |
| Replacing (Edit on the last message) | The last turn as a group under one line in the full foreground saying that sending replaces it, with Cancel; not dimmed. |
| Summarized (a summary, and the entries it replaces) | A separator of dim words between two rules above the summary; the entries before it as a group under one dim line saying they are no longer sent, not dimmed; the turn's message an automatic summary quotes with a dim line saying it is still sent. |

### Motion

Small, and never needed to understand a state: the breathing of a loading mark (opacity, 1.6s), the turn of a
chevron and the color change of a button (0.12s, ease-out). Only the mark breathes, the dot that leads a loading line
or a running step's node; the loading text stays steady, since at the low point of the breath it fell under 2:1. Two tokens carry it: `--bc-breathe`, the animation's name, and `--bc-fast`,
the duration of a transition. The reveal of controls shown on hover or focus (a code block's actions) fades their
opacity over `--bc-fast`. Under `prefers-reduced-motion: reduce`, and when VS Code sets `vscode-reduce-motion` on
`body`, they become `none` and `0s`, so new motion that reads them stops there too.

### Keyboard and focus

- Every control is a native element in the tab order; the DOM order is the visual order.
- A control revealed on hover is also revealed while the focus is inside its block (`:focus-within`), and hides with
  `opacity` only, never `visibility` or `display`, so it stays in the tab order, and the reveal moves nothing: its
  room stays reserved, or it is laid over the block. On a device without hover it always shows. A code block's Copy and Insert at cursor follow
  this rule, and neither moves the focus when clicked.
- One focus ring: `1px solid var(--vscode-focusBorder)`. It sits inside a field or a row (offset -1px), which fill
  their line, and outside a button (offset 2px), where a ring on the button's own fill would not show. The message
  box shows it on the border of its rounded field.
- A folded turn's row is a native `<summary>`: Tab reaches it, Enter and Space open and close it, with no key handler
  of ours. Folding at turn end moves no focus.
- Focus never moves on its own. When an approval request or a question opens, the focused element stays focused, so
  a key pressed at that moment cannot accept a write, run a command, or pick an answer. A webview test pins each. Written exceptions: opening
  History moves the focus into its search field, since the user asked for History and no approval control sits
  there. Escape in an empty search field closes History and gives the focus back to the History button. And a draft
  from the editor ("Add selection to chat", the quick fix "Fix with broke-code") closes History and moves the focus
  into the message box, since the user asked for it from the editor and the message box sends nothing on its own. The
  workbench may focus the panel just after the draft did, leaving nothing focused inside it; until the user clicks or
  presses a key in the panel, the message box takes that focus back. Edit on a queued message moves the focus
  into the message box, where its text comes back, since the user asked to edit it and the row they clicked goes.
  Edit on the last message moves the focus into the message box, where its text lands, since the user asked to edit
  there; the mention menu stays closed when the caret lands on a mention. Cancel on Retry's confirmation gives the
  focus back to Retry, since the button it was on goes; the confirmation itself renames the button the focus is on and
  moves nothing. Last, Cancel on Edit's mark gives the focus back to Edit, for the same reason. Quote moves the focus
  into the message box, caret at the end, since the user asked for it and the message box sends nothing on its own;
  when the Quote button goes while it holds the focus, no focus is moved.
  Queuing a message moves no focus, and neither do the queued texts that come back to the box after New chat, an
  open, or a delete, or that the queue could not take: the request came from the panel, which already has the focus
  where the user put it, and History stays open. Such a text that arrives while the panel has no message box (no
  provider) waits and lands in the box when it comes back; an editor draft is dropped instead.
- From the message box, Shift+Tab reaches Reject, then Accept or Run, then Always run when offered, then the reason
  field: the reason field comes first in the DOM, then Always run, then Accept or Run, then Reject, and nothing focusable may be added between them and the message
  box. The mode selector therefore comes after the message box: Tab from the message box reaches it, then the
  reasoning effort, then Send, then
  Stop while a reply is in flight, then the queued messages' controls, which sit under the box for the same reason. A
  webview test pins this order, with and without a queue.
- With a question open, Shift+Tab from the message box reaches Answer (unless the blank field disables it), then the
  answer field, then the options from last to first: the options come first in the DOM, then the field, then Answer,
  and nothing focusable may be added between them and the message box. A webview test pins this order, with a queue.
- The task list sits between the conversation and the message box, so while an approval or a question is open it leaves
  the tab order (`tabindex="-1"`): Shift+Tab still reaches the request first, and the pointer still opens the list. A
  webview test pins it.
- The `@` and `/` menus keep the focus in the message box (`aria-activedescendant`); the highlighted row is the
  visible focus there, so it must differ from its neighbours in every theme.
- The message box takes the focus back when a reply ends, unless History is open: the focus then stays where the user
  has it, so a key meant for the History search never edits or sends the message.
- Since the focus never moves to say what happened, one polite live region says it (`.announcer`, `role="status"`):
  mounted with the panel and kept, out of sight (clipped to 1px), each announcement a new child so a repeated text is
  read again. It says a call that waits for a decision with its tool and argument ("Waiting for your decision: run bun
  test"), a question the agent asks, a call that starts running ("Running read_file on src/a.ts", "Running bun test"),
  and how the reply in flight ended ("Reply finished.", "Stopped", a halt's
  reason), and Copy's outcome. A failed reply says nothing there: its error block is an alert. A step row's own
  "running…" and "waiting for your decision" are not live regions, so nothing is read twice.

## Do's and Don'ts

### Do

- Take every color from a `--vscode-*` variable, through a token, and prefer the variable that names the job.
- Give every new filled surface `--bc-edge`, every new selected row `--bc-edge-active`, every drawn line `--bc-line`.
- Read `--vscode-*` variables in the token layer only, under a role name.
- Use the editor font only for what is code.
- Keep one primary button per region.
- Look at a change in Default Light Modern, Default Dark Modern, and Default High Contrast before calling it done.

### Don't

- Don't write a literal color, an inline `style`, or a rule that depends on a theme's name. The two exceptions read
  `body.vscode-high-contrast`: the dim text strength and the status-colored alert text.
- Don't mark a state with color alone, or with a colored side stripe. The thread is a 1px neutral line, not a
  stripe on a block.
- Don't put the button colors on anything but a primary button and the latest user message.
- Don't add an icon font, a component kit, or Unicode glyphs as icons; draw the mark in CSS.
- Don't move the focus from code when the conversation changes.
- Don't let content set the panel's width.
