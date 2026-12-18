---
status: accepted
---

# The commit message is one provider request outside any agent turn, over the built-in Git extension looked up at run time

Until now every provider request belonged to an agent turn of the chat: the controller composed it, saved the
conversation, and ran the harness on the reply. The command "broke-code: Generate commit message" (#71) needs a
request of another kind: the staged diff of a git repository in, a commit message out, written to the Source
Control view's input box. It needs git access too, which broke-code did not have.

## One request, no harness, no conversation

The command sends one streaming request through the same client as the chat (`streamChat`), so the 300-second
limits, the redirect refusal, the size caps, the CA file, and the typed provider errors come with it, to the provider
and model selected in the chat, with that provider's key. The request is a system prompt asking for a Conventional
Commits message in English (a subject of at most 72 characters, asked of the model and not enforced, and an optional
body saying why), then the diff as the user message. It offers no tool and the reply is never parsed for a call: a
commit message has nothing to call. Reasoning is dropped, as the chat drops it from the history. The request goes
through the chat's context budget (`estimateTokens`, the 7/8 rule of `fillsContext`, the context sizes of
`brokeCode.contextSizes`): a diff over it is cut between files, whole files in order while they fit, and a first file
that alone exceeds the room is cut to it. A cut request says so to the model and to the user.

The reply is written once, when it has ended, cleaned of `<think>` text and of a code fence or quotes wrapping the
whole of it. Nothing streams into the input box (maintainer decision, 2026-11-11): text already shown there could not
be cleaned, and a cancel would have to restore the box. A box that already holds text is replaced only after the user
confirms, asked before the request so no request is wasted. A box the user changed during the run is asked about
again right before the write (maintainer decision, 2026-11-11), so the message never replaces text nobody agreed to
lose.

The command runs beside the chat, also while a chat reply is in flight, and touches no conversation: nothing is
saved and no entry is added. It shares nothing with the controller but the selection it reads (`snapshot.provider`,
`snapshot.model`). The core holds the request composition, the cleaning, and the flow over ports
(`CommitMessageGenerator`: git, provider request, user interface), so all of it is tested without `vscode`. The
provider error wording moved to the core (`describeProviderError` with a translator), so the command's notification
says what the chat says.

## The built-in Git extension, an optional lookup

Git access goes through the API of VS Code's built-in Git extension (`vscode.git`, API version 1). It is looked up
when the command runs (`extensions.getExtension("vscode.git")`, its exports, `getAPI(1)`), never declared in
`extensionDependencies`: the chat must keep working where git is disabled or missing, and a dependency would block
broke-code's activation there. A missing extension, `git.enabled` turned off, or git not found becomes a notification
of that command, nothing more. The API's declaration file is not copied: the few members used (`enabled`, `getAPI`,
`state`, `onDidChangeState`, `repositories`, `Repository.rootUri`, `inputBox.value`, `diff(cached)`) are typed
structurally and the exports are checked at run time. The Git extension ships in VSCodium (1.143 bundles
`vscode.git` 10.0.0).

## Considered options

- **An agent turn with a "commit" prompt.** Rejected: the harness, the tool list, and the conversation add nothing to
  a single answer and would save a conversation the user never started.
- **Running `git diff --cached` with `child_process`.** Rejected: it needs the repository list and the input box from
  the Git extension anyway, and a second way to reach git.
- **`extensionDependencies: ["vscode.git"]`.** Rejected: a user with git turned off would lose the chat.
- **Streaming the message into the input box.** Rejected, see above.

## Consequences

- broke-code now sends the staged diff of a repository to the selected provider, at the user's click only. The README
  "Privacy" section says so.
- The v1 goal names the chat panel only; this command is in scope by maintainer decision (#71). AGENTS.md "Boundaries"
  excludes git checkpoints, not this.
- The `@diff` mention (#66) can reuse the same git access.
- `diff(true)` holds the whole staged diff in memory, uncapped, before the cut: a huge staged change costs memory in
  the extension host for the length of the run.

## Note (2026-11-11): the diff against `HEAD` for `@diff`

The `@diff` mention (#82) reuses the git access: the lookup (`lookUpGit`: the missing and disabled checks, the wait
for `initialized`) moved to `src/core/git.ts`, over the extension handle `src/extension/git.ts` passes, shared with this command, whose behavior is unchanged. It reads
staged and unstaged changes together with `Repository.diffWith("HEAD", <path>)`, never `diffWithHEAD(path)`. Verified
in the Git extension's source (`extensions/git/src/git.ts`, `release/1.101`): `diffWith(ref, path)` runs
`git diff <ref> -- <path>` in the repository root and returns its whole output, while `diffWithHEAD(path)` runs
`git diff -- <path>`, the unstaged changes only, and without a path both return a list of changed files, not a patch.
`git diff HEAD -- .` shows a file changed both in the index and after once, with both changes. A relative path goes
through unchanged but for each `\` turned into `/`, and an absolute path equal to the repository root becomes an empty
pathspec, which git refuses, so the root goes as `.`. The path goes as a literal pathspec, `:(literal)<path>`: bare, git
reads a folder a repository names `app*`, `[x]`, `?`, or `:e` as a wildcard or pathspec magic, which matches paths
outside the folder (`app*` matches `app-private`) and would send their changes to the provider. A folder whose path holds
a `\` fails without running git, since the Git extension would turn it into another folder's path. Concatenating the
staged and the unstaged diffs was rejected: it shows a twice-changed file twice.

A folder whose diff fails beside a folder with a diff no longer fails the whole mention (maintainer decision,
2026-11-11): the diffs read are attached, and one line per failed folder below the block tells the model which folder
failed and why; the chip counts the failed folders in the error color. Failing the whole mention threw away diffs that
were read; leaving the folder out would pass its failure silently. With no diff read, a failure still fails the
mention.

## Note (2026-12-18): diffs bound for a provider leave PDFs out, so broke-code runs git itself

Reading PDF text (`docs/spec/mentions.md`) keeps a PDF's bytes away from the provider, but `@diff` and the commit
message sent whatever `git diff` printed, the raw source of a PDF git reads as text included. Both diffs now leave
out every path whose name ends with `.pdf`, with one exclude pathspec, `:(exclude,icase,glob)**/*.pdf`, beside the
folder's literal pathspec, and name the changed PDFs on a line before the diff (`diffWithoutPdfs` in
`src/core/git.ts`). The Git extension's API cannot pass it: `diffWith(ref, path)` and `diff(cached)` take one path or
none, and API 1 has no way to run another git command. So this reverses the option rejected above: broke-code now runs
`git diff` with `child_process.execFile`, never a shell, using the git the extension found and runs (`git.path` of its
API, which honors the `git.path` setting), in the root of a repository the extension opened. The extension still
finds the repositories and owns the input box, so this adds no second way to find git and no second repository list.

Native filtering was chosen over removing `diff --git` sections from the output: git quotes some paths, a rename
spans two names, and a textconv or external diff changes what a section looks like, so a parser would have to follow
git's output format exactly. The pathspec acts before git prints anything. `--no-ext-diff` keeps an external diff from
running and printing something other than a patch. `--no-textconv` keeps a repository's `textconv` filter from
running a program and printing its output in place of a file's, and `--submodule=short` keeps `diff.submodule` from
printing a submodule's files, where this repository's pathspec does not reach; a submodule shows only as the commit
hashes it moved between. The pathspec environment variables are dropped, since `GIT_LITERAL_PATHSPECS=1` turns the
exclude into a literal path that matches nothing. `GIT_OPTIONAL_LOCKS=0` keeps the read from refreshing the index.

The caps are per git run, not per read. A read runs git twice, the patch then the changed names: the patch's output
is capped at 64 MiB, which ends the uncapped read this ADR's consequences named, and the names' at 8 MiB, a list far
longer than any patch under 64 MiB needs, so one read holds at most 72 MiB. Each run has a 30-second timeout.
On timeout, Stop (`@diff`), or Cancel (the commit message), `execFile` sends SIGTERM to its direct child only.
Git started by a wrapper script set as `git.path` receives no signal and may continue running. A process group
would not guarantee that descendants stop because a wrapper can leave the group. The two runs are not one snapshot:
a change staged between them can be named and not shown, or shown and not named. Only the note can be wrong, since each patch leaves
every PDF out, so the runs stay separate rather than lock the repository, which the Source Control view also writes.
A folder whose path holds a `\` is now diffed, since no path goes through `diffWith` any more.
Verified against git 2.56.1 in `src/core/git.test.ts`: added, deleted, changed, and renamed PDFs, `.PDF`, a file
named `.pdf`, a folder named `x.pdf` (kept), folder scope, `GIT_LITERAL_PATHSPECS`, `GIT_EXTERNAL_DIFF`, a
repository configuring `diff.submodule=diff` and a `textconv` filter, Stop killing git, and the names' cap.
