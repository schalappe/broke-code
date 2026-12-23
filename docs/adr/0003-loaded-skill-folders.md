---
status: accepted
---

# A loaded skill's folder outside the workspace is readable by its absolute real path, read-only, for the rest of the conversation

A skill is more than its `SKILL.md`: the Agent Skills format lets the instructions point at reference files, templates,
and scripts in the skill's folder. A personal skill lives in `~/.agents/skills/`, outside every workspace folder, and
the tools act inside the workspace only. Without an exception the model could read a skill's instructions and none
of the files they name.

`load_skill(name)` loads a skill listed to the model. Its `ok` result opens with
`Skill <name> loaded; its files live in <real folder path>; read them by that absolute path.`, then the `SKILL.md`
body without its frontmatter, cut to the mention caps (1 MiB, 2,000 lines) with the usual notice. From then on, for
the rest of the conversation, `read_file`, `list_files`, and `search` also accept an absolute path inside that folder.
Nothing else gets the exception: mentions never do, and the write tools never do, so a planned write into a loaded
skill's folder outside the workspace is refused as `outsideWorkspace`. A workspace skill's folder is part of the
workspace, so the usual workspace rules apply to it, writes included.

## One boundary check, with read-only roots

The exception lives in the shared read boundary (`workspaceFiles.ts`), which `read_file`, `list_files`, and `search`
all go through, as extra read-only roots beside the workspace folders. A path written inside a loaded skill's folder
is checked with the workspace rule: resolved with `realpath`, then opened, resolved again, and the open handle must be
the same device and inode as that path. The write boundary never takes the read-only roots.

## Symlink policy

This section is about a loaded skill's folder outside the workspace; a workspace skill's folder follows the workspace
rules, its symlinks resolving anywhere in the workspace (maintainer decision, 2026-11-09).

A path written inside a loaded skill's folder must resolve inside that same folder. A symlink in it to elsewhere is
`outsideWorkspace`, also one into another loaded skill's folder or into the workspace: each folder is held to itself,
as a workspace folder is. When loaded folders nest (two personal skills linked to nested folders), a path is held to
the deepest one that holds it, so the inner skill cannot reach its outer one through a link. The folder is matched by
the real path discovery found, never resolved again, so a skill folder swapped for a symlink since its discovery
leads elsewhere and stays outside. An absolute path inside a loaded folder is read as written: a multi-root folder
whose name prefixes it (`/private`) never reroutes it into the workspace.

Every file of a skill lies in its own folder, `SKILL.md` included (maintainer decision, 2026-11-09). Discovery skips a
personal or workspace skill whose `SKILL.md` resolves outside the skill folder's real path, with an
`outsideSkillFolder` warning; a personal skill folder that is itself a symlink stays accepted, its real path being the
root. A listed skill is therefore loadable. `load_skill` still reads `SKILL.md` by the read rule above, as the
boundary, so a `SKILL.md` swapped for a link out after discovery gives an error saying it links outside the skill's
folder.

## Why an absolute path

The model writes the folder's absolute real path, as the load result gives it. A virtual prefix (`skill:review/…`
or `@skills/review/…`) would go through the mention resolver, where a multi-root workspace folder may hold any name,
`/` included, so a prefix could clash with a folder name. A new tool argument (`skill`) would widen the three read
tools' specs for every call. An absolute path needs neither: the resolver already takes absolute paths, and `search`
inside a folder outside the workspace prints the absolute paths the model reads them by; inside a workspace skill's
folder it prints workspace paths, as anywhere in the workspace.

## The loaded set is derived from the conversation

A skill is loaded in a conversation when the conversation holds an `ok` `load_skill` step for its name, or a user
entry that loaded it with `/<name>` (its `skill` field, `loaded`). An `error` step, a step dropped by Stop, a malformed
call, and a user entry whose `SKILL.md` could not be read at send load nothing. Before each tool call the controller
maps those names to folders through the current send's discovery, so a load earlier in the same turn counts at the
next call, a reopened conversation keeps its loaded skills with no new version, and a skill that vanished since is
simply no longer readable. Loading a skill already loaded answers `ok`, "already loaded", without the body, which the
conversation already holds; this holds for a skill kept from the model too, once the user loaded it with `/<name>`,
since an error there contradicts the text the conversation holds and models then refuse that text as injected.

`load_skill` is offered, with its prompt rule, only while a skill is listed to the model, like the Skills section: a
workspace without skills spends no prompt on it, and the prompt of every eval scenario without a skill stays as it was measured. Its call is then a malformed one.

## Considered options

- **A virtual path prefix.** Rejected: it clashes with multi-root folder names in the mention resolver.
- **A `skill` argument on the read tools.** Rejected: it widens three specs for a rare case.
- **A record field listing the loaded skills.** Rejected: the `load_skill` steps already say it, so a list beside them
  would be a second record of the same fact that could disagree with them.
- **Symlinks resolving anywhere inside any loaded skill or the workspace.** Rejected: one rule per folder is simpler
  to state and check, and a skill reaching another folder through a link is reachable by its own path anyway.

## Consequences

- A personal skill's reference files are readable after its load and refused before, with the usual
  `outsideWorkspace` wording.
- `/<name>` (#50) reuses `loadSkillText`, with the user's arguments, and marks the user entry with an optional
  `skill` field, so a skill the user loads also opens its folder, also once reopened. An optional field added to an
  entry does not bump the record version: an older build drops the unknown key and reads the rest, and a record
  without the field reads as before. Only a field whose absence changes what an older record means needs a version.
- A skill folder with thousands of files is searched whole by `search` with that folder as its `path`; the usual
  2,000-line and 30-second caps bound it.

## Note (2026-11-11): a new value of an existing field

The rule above covers an optional key added to an entry, which an older build drops. It does not cover a new value of
an existing field, such as the mention kind `problems` and its status `noProblems` (#81): an older build validates
the field, finds the value unknown, and skips the whole record as invalid, keeping it on disk. The record still stays
version 2, since a version bump would hide the conversation from an older build all the same. Accepted by the
scout of #81 on 2026-11-11: such a record shows again once the newer build is back. The same holds for the mention kind
`diff` and its statuses `noChanges`, `noRepository`, and `gitUnavailable` (#82), and for the mention
kind `selection` and its statuses `noEditor` and `emptySelection` (#83); its optional `range` follows the rule above.

## Note (2026-11-12): loaded skills after a summary

`/compact` (#90) adds a summary to the conversation, and from then on the history sent starts at the last summary that
ended `done` with text. The loaded set above is still derived from the whole record, so a skill loaded before the
summary keeps its folder readable. But the text of that load is no longer sent, so "already loaded" would now claim a
body the model can no longer see: `load_skill` answers "already loaded" only for a skill loaded in the history sent,
from that summary on (`ToolContext.sentSkillRoots`, beside `skillRoots`), and returns the body again for one loaded
only before it, a skill kept from the model that the user loaded with `/<name>` included (schalappe, 2026-11-12). The
mark is an optional `summary: true` on the assistant entry, so the record stays version 2 under the rule above: an
older build shows the summary as an ordinary answer and resends the whole history, which is harmless.

An automatic summary (#91, `brokeCode.autoCompact`) also sends its turn's user message after it, so that message, a
`/<name>` load included, counts as sent: the history sent is derived by `sentEntries`, the quoted message then the
entries from the summary on. No field marks the summary automatic: the turn's next reply following it does
(`isAutomaticSummary`), so the record stays version 2.

## Note (2026-12-23): the command output folder is a read-only root too

Requested by the maintainer (schalappe). A `run_command` output over 2,000 lines or 1 MiB now shows its start and its
end, and the kept text is saved in a file the result names. That file lies in a temporary folder of the window, outside
the workspace, so the read tools take the folder as one more read-only root, under the boundary check above. The skills
are no longer the only exception, but nothing else changes: only an absolute path reaches the folder, a symlink out of
it is `outsideWorkspace`, mentions never enter it, and the write boundary never takes it.

The folder is no loaded skill. It reaches the read tools as `ReadToolOptions.commandOutputRoot`, from the command
environment, and never through `ToolContext.skillRoots`, which stays derived from the conversation. It lives as long as
the window, so a reopened conversation may name a file that is gone, and the read is then refused.

The `run_command` description the model reads changed with it. The eval was not run on this change.
