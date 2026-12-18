/**
 * @module markdownConversion
 * The host side of `broke-code.convertToMarkdown`: the active editor's document read when the command runs, the
 * progress notification, and the new untitled Markdown editor, over the core's `MarkdownConverter`.
 */
import { basename } from "node:path";
import * as vscode from "vscode";
import { type ChatModel, streamChat } from "../core/client";
import {
  CONVERT_TO_MARKDOWN_COMMAND,
  type ConversionPorts,
  type HtmlSource,
  MarkdownConverter,
  SOURCE_MAX_LENGTH,
} from "../core/markdownConversion";
import type { ProviderSupport } from "../core/providerSupport";
import { withCancellableProgress } from "./progress";

/**
 * Register the command. `chatModel` gives the chat's provider and model; `providerSupport` is the chat's memory of
 * each model. The disposable aborts every run, so deactivation opens nothing.
 */
export function registerMarkdownConversionCommand(
  chatModel: () => Promise<ChatModel | undefined>,
  providerSupport: ProviderSupport,
): vscode.Disposable {
  const ports: ConversionPorts = {
    chatModel,
    stream: streamChat,
    providerSupport,
    withProgress: (name, task) => withCancellableProgress(vscode.l10n.t("Converting {0} to Markdown…", name), task),
    openMarkdown: async (text) => {
      const document = await vscode.workspace.openTextDocument({ language: "markdown", content: text });
      await vscode.window.showTextDocument(document, { preview: false });
    },
    showError: ({ message, detail }) => void vscode.window.showErrorMessage(detail ? `${message} ${detail}` : message),
  };
  const converter = new MarkdownConverter(ports, vscode.l10n);
  // [!]: Any argument is ignored: from a menu, the Command Palette, or another extension, the run converts the active
  // editor's document, so every caller goes through the same checks.
  const command = vscode.commands.registerCommand(CONVERT_TO_MARKDOWN_COMMAND, () => converter.run(readSource));
  return vscode.Disposable.from(command, { dispose: () => converter.dispose() });
}

/** Expose the active document without indexing or copying its text until the converter needs it. */
function readSource(): HtmlSource | undefined {
  const document = vscode.window.activeTextEditor?.document;
  if (!document) return undefined;
  const { uri } = document;
  return {
    uri: uri.toString(),
    scheme: uri.scheme,
    name: basename(uri.path),
    exceedsLimit: () => {
      const lastLine = document.lineCount - 1;
      // Each line break counts at least once. Reject on that bound before offsetAt can index the lines.
      return lastLine > SOURCE_MAX_LENGTH || document.offsetAt(document.lineAt(lastLine).range.end) > SOURCE_MAX_LENGTH;
    },
    text: () => document.getText(),
  };
}
