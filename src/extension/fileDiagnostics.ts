/**
 * @module fileDiagnostics
 * The editor side of a written change's error report: one file's document, its diagnostics, and the TypeScript
 * extension's answers, as `core/errorReport.ts` asks for them. When to read them and what to say of them is decided
 * there.
 */
import * as vscode from "vscode";
import type { FileDiagnostics } from "../core/errorReport";
import type { Diagnostic } from "../core/problems";

/** The setting that shows `STYLE_CHECKS` as warnings, under `js/ts` or its older name under `typescript`. */
const STYLE_SETTING = "reportStyleChecksAsWarnings";

/** A diagnostic as the TypeScript server's protocol gives it: `line` and `offset` count from 1. */
type ServerDiagnostic = {
  start: { line: number; offset: number };
  text: string;
  category: string;
  code?: number;
  source?: string;
};

/**
 * TypeScript's style checks: unused variable, type, property, and imports, unreachable code, unused label, case that
 * falls through, path without a return. The TypeScript extension shows them as warnings unless a setting says otherwise.
 */
const STYLE_CHECKS: ReadonlySet<number | undefined> = new Set([6133, 6196, 6138, 6192, 7027, 7028, 7029, 7030]);

/** The documents and diagnostics of `vscode`, each diagnostic as the raw record `raw` makes of it. */
export function fileDiagnostics(raw: (uri: vscode.Uri, diagnostic: vscode.Diagnostic) => Diagnostic): FileDiagnostics {
  const isFile = (uri: vscode.Uri, path: string) => uri.toString() === vscode.Uri.file(path).toString();
  const loaded = (path: string) => vscode.workspace.textDocuments.find((document) => isFile(document.uri, path));
  return {
    // [>]: Loads the document without an editor: no tab opens, and VS Code drops it again by itself after a while.
    open: async (path) => (await vscode.workspace.openTextDocument(vscode.Uri.file(path))).languageId,
    text: (path) => loaded(path)?.getText(),
    read: (path) => {
      const uri = vscode.Uri.file(path);
      return vscode.languages.getDiagnostics(uri).map((diagnostic) => raw(uri, diagnostic));
    },
    onDiagnostics: (path, listener) => {
      const registration = vscode.languages.onDidChangeDiagnostics(({ uris }) => {
        if (uris.some((uri) => isFile(uri, path))) listener();
      });
      return () => registration.dispose();
    },
    onText: (path, listener) => {
      const registration = vscode.workspace.onDidChangeTextDocument(({ document }) => {
        if (isFile(document.uri, path)) listener();
      });
      return () => registration.dispose();
    },
    ask: async (path, signal) => {
      const document = loaded(path);
      const extension = vscode.extensions.getExtension("vscode.typescript-language-features");
      if (!document || !extension || !validates(document)) return undefined;
      // [>]: It registers its command when it activates, which opening the document may only have begun.
      await extension.activate();
      const [syntactic, semantic] = await Promise.all([
        serverDiagnostics("syntacticDiagnosticsSync", document.uri, signal),
        serverDiagnostics("semanticDiagnosticsSync", document.uri, signal),
      ]);
      if (!syntactic || !semantic) return undefined;
      const styleIsError = !isOn(document, "js/ts", STYLE_SETTING) || !isOn(document, "typescript", STYLE_SETTING);
      return [...syntactic, ...semantic]
        .filter(({ category, code }) => category === "error" && (styleIsError || !STYLE_CHECKS.has(code)))
        .map(({ start, text, source }) => ({
          scheme: document.uri.scheme,
          path: document.uri.fsPath,
          line: start.line - 1,
          character: start.offset - 1,
          severity: "error",
          message: text,
          source: source || "ts",
        }));
    },
  };
}

/** Whether the settings let the TypeScript extension check `document`: its command answers even when they do not. */
function validates(document: vscode.TextDocument): boolean {
  const own = document.languageId.startsWith("typescript") ? "typescript" : "javascript";
  return isOn(document, "js/ts", "validate.enabled") && isOn(document, own, "validate.enable");
}

/** Whether the setting `key` of `section`, on by default, is on for `document`. */
function isOn(document: vscode.TextDocument, section: string, key: string): boolean {
  return vscode.workspace.getConfiguration(section, document).get<boolean>(key) !== false;
}

/** What the TypeScript extension's server answers to `command` on `file`; `undefined` when it gives no answer. */
async function serverDiagnostics(
  command: "syntacticDiagnosticsSync" | "semanticDiagnosticsSync",
  file: vscode.Uri,
  signal: AbortSignal,
): Promise<ServerDiagnostic[] | undefined> {
  const cancellation = new vscode.CancellationTokenSource();
  const cancel = () => cancellation.cancel();
  signal.addEventListener("abort", cancel, { once: true });
  if (signal.aborted) cancel();
  try {
    const answer = await vscode.commands.executeCommand<{ type: string; body?: ServerDiagnostic[] } | undefined>(
      "typescript.tsserverRequest",
      command,
      { file },
      undefined,
      cancellation.token,
    );
    return answer?.type === "response" ? answer.body : undefined;
  } finally {
    signal.removeEventListener("abort", cancel);
    cancellation.dispose();
  }
}
