/**
 * @module alwaysRun
 * The always-run commands (ADR 0002, addendum of 2026-12-23): the exact pairs of command and folder the user chose
 * "Always run" for, which later run without asking, in the sandbox. Kept in the workspace memento, never in a settings
 * file, so a repository cannot ship one. The controller decides when an entry applies, and checks the denied commands
 * at each run; this module only stores, matches, and lists the entries.
 */
import type { ChoiceStore } from "./chatController";
import type { Translator } from "./modelList";

/** `command`: the text exactly as the model wrote it. `cwd`: the real path of the folder it runs in. */
export type AlwaysRunEntry = { command: string; cwd: string };

export const ALWAYS_RUN_KEY = "brokeCode.alwaysRun";
/** Most entries kept; one more drops the oldest, which then asks again. */
export const MAX_ALWAYS_RUN = 50;

/** The stored entries, oldest first. Anything of another shape under the key is no entry, so its command asks. */
export function alwaysRunEntries(store: ChoiceStore): AlwaysRunEntry[] {
  const stored = store.get<unknown>(ALWAYS_RUN_KEY);
  return Array.isArray(stored) ? stored.filter(isEntry).slice(-MAX_ALWAYS_RUN) : [];
}

function isEntry(value: unknown): value is AlwaysRunEntry {
  const entry = value as Partial<AlwaysRunEntry> | null | undefined;
  return typeof entry?.command === "string" && typeof entry.cwd === "string";
}

/** [!]: Strict equality, never a prefix or a normalized form: a longer command could do anything. */
function same(a: AlwaysRunEntry, b: AlwaysRunEntry): boolean {
  return a.command === b.command && a.cwd === b.cwd;
}

export function isAlwaysRun(store: ChoiceStore, entry: AlwaysRunEntry): boolean {
  return alwaysRunEntries(store).some((stored) => same(stored, entry));
}

/** The latest save or removal asked of each store: settles once it and those before it have ended. Never rejects. */
const lastChange = new WeakMap<ChoiceStore, Promise<void>>();

/**
 * Settles once every save and removal asked so far has ended. [!]: Wait for it before `isAlwaysRun` decides a run: the
 * memento shows a new value while its write is pending, and that write may still fail.
 */
export function alwaysRunSettled(store: ChoiceStore): Promise<void> {
  return lastChange.get(store) ?? Promise.resolve();
}

/** Save what `next` makes of the entries, once the changes before it have ended. A failed save rejects, the list as before. */
function change(store: ChoiceStore, next: (entries: AlwaysRunEntry[]) => AlwaysRunEntry[]): Promise<void> {
  const changed = alwaysRunSettled(store).then(async () => {
    const before = alwaysRunEntries(store);
    try {
      await store.update(ALWAYS_RUN_KEY, next(before));
    } catch (error) {
      // [!]: VS Code's memento keeps the new value in memory when its write fails: put back, or a command the user was
      // told is not remembered would run without asking until the reload. This write may fail too; the memory is what
      // counts, and the first failure is the one reported.
      await Promise.resolve(store.update(ALWAYS_RUN_KEY, before)).catch(() => {});
      throw error;
    }
  });
  lastChange.set(
    store,
    changed.catch(() => {}),
  );
  return changed;
}

/** Store `entry` as the latest one. Rejects when the save fails, and the list is then as it was. */
export function rememberAlwaysRun(store: ChoiceStore, { command, cwd }: AlwaysRunEntry): Promise<void> {
  const entry = { command, cwd };
  return change(store, (entries) =>
    [...entries.filter((stored) => !same(stored, entry)), entry].slice(-MAX_ALWAYS_RUN),
  );
}

/** Remove `removed` from the entries. Rejects when the save fails, and the list is then as it was. */
export function forgetAlwaysRun(store: ChoiceStore, removed: readonly AlwaysRunEntry[]): Promise<void> {
  return change(store, (entries) => entries.filter((stored) => !removed.some((entry) => same(stored, entry))));
}

/** A row of the list: the command, and its folder as the description. */
export type AlwaysRunPickItem = { label: string; description: string; entry: AlwaysRunEntry };

/**
 * What `manageAlwaysRun` needs from the host. `pick`: shows `items` under `placeholder`, several pickable, and settles
 * with the picked ones, or `undefined` when dismissed. `showInfo` and `showError`: show a message to the user.
 */
export type AlwaysRunPorts = {
  pick(items: AlwaysRunPickItem[], placeholder: string): Promise<AlwaysRunPickItem[] | undefined>;
  showInfo(message: string): void;
  showError(message: string): void;
};

/** What the editor's Quick Pick would draw as an icon, such as `$(date)`. */
const ICON = /\$\([A-Za-z0-9-]+(?:~[A-Za-z]+)?\)/g;

/** "Manage always-run commands": list the entries and remove the picked ones. A failure is logged and shown. */
export async function manageAlwaysRun(store: ChoiceStore, ports: AlwaysRunPorts, l10n: Translator): Promise<void> {
  const entries = alwaysRunEntries(store);
  if (entries.length === 0) {
    ports.showInfo(l10n.t("No command is always run in this workspace."));
    return;
  }
  const items = entries.map((entry) => ({
    // [>]: A backslash makes the editor show `$(date)` as text: the user must read the command as it runs.
    label: entry.command.replace(ICON, "\\$&"),
    description: entry.cwd,
    entry,
  }));
  try {
    const picked = await ports.pick(items, l10n.t("Pick the always-run commands to remove"));
    if (!picked || picked.length === 0) return;
    await forgetAlwaysRun(
      store,
      picked.map((item) => item.entry),
    );
  } catch (error) {
    console.error("broke-code: could not remove always-run commands", error);
    ports.showError(l10n.t("Could not remove the always-run commands: {0}", String(error)));
  }
}
