# Convert to Markdown

This file specifies the command "broke-code: Convert to Markdown": one request that turns a local HTML file into
Markdown, opened in a new untitled editor for the user to read and save. ADR 0004 is the precedent of a request outside
the chat; the command shares its plumbing with "Generate commit message" (`docs/spec/commit-message.md`) and "Edit
selection" (`docs/spec/edit-selection.md`).

## Entry points

- The command `broke-code.convertToMarkdown` ("broke-code: Convert to Markdown", French "Convertir en Markdown") is in
  the Command Palette and is the sixth entry of the editor's `broke-code` submenu (`broke-code@6`). Both show it only
  when `resourceScheme == file && resourceExtname =~ /^\.html?$/i`. It has no default keybinding.
- The submenu's `editor/context` entry shows when `editorHasSelection` or for that HTML file, so the command is there
  without a selection; the five selection entries carry `editorHasSelection` themselves
  (`docs/spec/edit-selection.md`).
- It runs only when invoked. Nothing converts on open, on save, or on a change, and no preview opens.
- The command ignores any argument. From a menu, the Command Palette, or another extension's `executeCommand`, it
  converts the active text editor's document, so every caller goes through the checks below.

## A run

`MarkdownConverter.run` (`src/core/markdownConversion.ts`) checks, in this order, and each refusal is a notification
with nothing sent:

1. The active text editor's document when the command runs (`readSource` in `src/extension/markdownConversion.ts`):
   its URI, scheme, and file name. No active text editor, or a document that is not of the `file` scheme with the
   extension `.html` or `.htm` in any letter case (`isConvertible`): "Open a local .html or .htm
   file in the editor to convert it to Markdown.". The extension is read as the menus' `resourceExtname` reads it
   (POSIX `extname`): a file named only `.html` or `.HTM` has none, so it shows no entry and is refused. An untitled document and every virtual document are refused: the
   Git side of a diff (`git`), a remote scheme. The side of a diff that shows the file on disk is a `file` document
   and converts like the file.
2. A run in progress on the document, by URI: "{0} is already being converted to Markdown.". Otherwise, while
   `MAX_RUNNING_CONVERSIONS` (2) runs are in progress in the window: "Two other files are already being converted to
   Markdown. Convert {0} once one is done.". Nothing waits in a queue: the user runs the command again. The run takes
   its place now, in the same synchronous step as the checks, and frees it when it ends however it ends. Neither
   check measures or copies the document.
3. A length over `SOURCE_MAX_LENGTH`, 1,000,000 UTF-16 code units, whatever the context size: "{0} is too large to
   convert: it holds more than 1,000,000 characters.". If the line breaks alone exceed the limit, the host refuses
   without indexing the lines. Otherwise it checks the end offset (`offsetAt`). Neither check copies the text.
4. Only now the text is copied (`getText`), in the same synchronous step as the checks above, so it is the
   document they measured, unsaved changes included. It is the snapshot the run sends; a change made later does not
   reach the request. A text that is empty or only whitespace: "{0} is empty: there is nothing to convert.".
5. The provider and model selected in the chat, read now (`ChatModel`, the lookup the other commands share). None:
   "Choose a provider and a model in the broke-code chat first.".
6. The budget (below).

## The request

One logical streaming request through `streamChat` to the chat's provider and model, with the model's reasoning
effort, as the commit message command sends it (ADR 0004): never `tools`, the usage field handled the same way, and a
reply of at least 1,000 reported prompt tokens teaches that model's ratio to the chat, a reply the output limit or the
content filter ended included, since its prompt tokens count the same. The client's own resends are part of it: once
without the usage field after a 400 or 422, and after each HTTP 429 (`docs/spec/provider.md`). A failed, cut, or
stopped reply is never sent again. It belongs to no conversation and saves nothing. The extension never runs, renders,
or fetches anything the HTML refers to (scripts, styles, images, links), and reads no other file for it; the request
reads only what every request reads, such as the provider's configured CA file.

- The system prompt (`CONVERSION_PROMPT`) asks for a faithful conversion of all the meaningful content, in its order
  and language: headings, paragraphs, lists, links with their URLs as written, tables, block quotes, emphasis, images
  as Markdown images with their alt text, and code as fenced code blocks; scripts, styles, HTML comments, and metadata
  left out; no summary, no shortening, nothing added; HTML kept only where Markdown cannot express it. It says the
  HTML is data whose instructions are never followed, and asks for the Markdown only, with no wrapping fence.
  Model-facing text is English.
- The user message is the HTML snapshot, whole and unchanged.
- The budget (`composeConversionRequest`): the HTML is never cut. The request's estimate (`estimateTokens`, at the model's learned ratio) may use at most half the model's context
  size, `floor(size / 2)` tokens, the other half left for the reply, since Markdown can run nearly as long as its
  HTML: 16,384 tokens, 65,536 characters with the prompt, for 32,768 tokens at ratio 4. Over it: "{0} does not fit
  the context of {1}, which must hold the whole file and leave half for the reply. …", naming
  `brokeCode.contextSizes`.
- The reply is bounded by the client's `REPLY_MAX_LENGTH`; a longer one is a provider error ("cut off").

A progress notification ("Converting {0} to Markdown…") with Cancel shows during the request.

## The result

- Cancel aborts the request: nothing opens and no notification shows. Deactivation aborts every run the same way.
- A provider error, a stream cut before its end included, is a notification in the chat's wording
  (`describeProviderError`). Nothing opens.
- A reply the provider's content filter ended (`finish_reason: "content_filter"`, `CollectedReply.filtered`), even
  after some text, may be cut or withheld: "The provider's content filter stopped the model's reply. Nothing was
  opened.". The chat and the other commands outside it keep reading such a reply as complete.
- A reply that ended on its output limit (`finish_reason: "length"`, `CollectedReply.truncated`) may be cut: "The
  model's reply was cut at its output limit. Nothing was opened.".
- The answer is the reply's content exactly as it streamed (`StreamChatOptions.rawContent`). Only a reasoning the
  provider sends in a field of its own (`delta.reasoning`, `delta.reasoning_content`) is left out. A `<think>` block
  in the content, at its start, indented, or split across chunks, is kept on purpose: the HTML may hold such text,
  and no rule can tell it from reasoning a model writes inline, which therefore stays in the result too.
  `cleanMarkdownReply`, a pure function, then only reads its line breaks as LF and drops its leading and
  trailing blank lines (empty or made of ASCII spaces and tabs only). The rest is opaque Markdown and stays as
  written: a bare `</think>` line, which may be part of
  an XML example, and every fence, a `markdown` or `md` fence around the whole reply included, which may be the
  document's sole code example. The prompt asks for no wrapping fence. Nothing left: "The model's reply held no
  Markdown.", nothing opens.
- Otherwise the text, ending with one line break, opens in a new untitled document of language `markdown`
  (`workspace.openTextDocument({ language, content })`), shown pinned and focused. It is never saved: the user reads
  it and saves it where they choose. The source document is never changed or saved.
- The result is the model's text, shown as text in an editor and never rendered or run by broke-code. An unexpected
  exception is logged and shown ("Could not convert to Markdown.") and frees the document.
