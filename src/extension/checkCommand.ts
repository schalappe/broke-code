/**
 * @module checkCommand
 * "Set the check command": the input box that sets or clears the workspace's check command.
 */
import * as vscode from "vscode";
import { checkCommand, saveCheckCommand } from "../core/checkCommand";

/**
 * Ask for the check command, the box holding the current one, and save it in `workspaceState`. An empty text clears
 * it; Escape saves nothing. A failed save is logged and shown.
 */
export async function askCheckCommand(workspaceState: vscode.Memento): Promise<void> {
  const text = await vscode.window.showInputBox({
    title: vscode.l10n.t("Check command"),
    prompt: vscode.l10n.t(
      "Runs in the sandbox, without a click, when a turn that changed files ends. Leave it empty to turn it off.",
    ),
    placeHolder: vscode.l10n.t("For example bun test"),
    value: checkCommand(workspaceState) ?? "",
    ignoreFocusOut: true,
  });
  if (text === undefined) return;
  try {
    await saveCheckCommand(workspaceState, text);
  } catch (error) {
    console.error("broke-code: could not save the check command", error);
    void vscode.window.showErrorMessage(vscode.l10n.t("Could not save the check command: {0}", String(error)));
  }
}
