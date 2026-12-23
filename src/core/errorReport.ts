/**
 * @module errorReport
 * The error report of a written change: the errors VS Code finds in the file once it has read the new text, those new
 * since the change listed and those already there counted, added to the write tool's `ok` result. It never says that a
 * file is clean: a language service that reports nothing, or not in time, leaves the result as it was. The host gives
 * the editor's side through `FileDiagnostics`; the waiting and the comparison live here.
 */
import type { ApprovalRequest, Decision } from "./approval";
import type { ToolContext } from "./chatController";
import { type Diagnostic, problemLine, workspacePath } from "./problems";
import type { WorkspaceRoot } from "./workspaceFiles";
import type { ChangeApplier, PlannedChange } from "./writeTools";

/**
 * What the editor knows of one file, by its absolute path. `open`: loads it in the background, never shown, so the
 * language services analyze it, and gives its language id. `text`: the text the editor holds now, `undefined` while it
 * is not loaded. `read`: every diagnostic held for it now. `onDiagnostics` and `onText`: call `listener` each time its
 * diagnostics, or its text, change, until the function returned is called. `ask`: the errors the TypeScript extension
 * finds in the text the editor holds now, `undefined` when it does not answer; `signal` cancels the request. Each may
 * throw or reject: the report is then left out.
 */
export type FileDiagnostics = {
  open(path: string): Promise<string>;
  text(path: string): string | undefined;
  read(path: string): readonly Diagnostic[];
  onDiagnostics(path: string, listener: () => void): () => void;
  onText(path: string, listener: () => void): () => void;
  ask(path: string, signal: AbortSignal): Promise<readonly Diagnostic[] | undefined>;
};

/**
 * `quietMs`: how long no diagnostic may change before the errors count as settled, since a service reports in several
 * steps. `limitMs`: the longest wait for the errors before the write, and again for those after it. `setTimer`: runs
 * `run` once after `ms`, unless the function it returns is called first.
 */
export type WatchTiming = {
  quietMs: number;
  limitMs: number;
  setTimer(run: () => void, ms: number): () => void;
};

const TIMING: WatchTiming = {
  quietMs: 300,
  limitMs: 2000,
  setTimer: (run, ms) => {
    const timer = setTimeout(run, ms);
    return () => clearTimeout(timer);
  },
};

/**
 * The languages whose errors are asked for (`FileDiagnostics.ask`), never waited for: the TypeScript extension reports
 * diagnostics by itself only for files open in a tab.
 */
const ASKED_LANGUAGES: ReadonlySet<string> = new Set([
  "typescript",
  "typescriptreact",
  "javascript",
  "javascriptreact",
]);

/** The language id of a file VS Code knows no language for: no service will report on it. */
const NO_LANGUAGE = "plaintext";

/** Errors a report lists; the rest are counted. */
const MAX_REPORTED_ERRORS = 20;

/** The errors of a file after a write, and before it: `undefined` when those were not known at the write. */
export type FileErrors = { before: readonly Diagnostic[] | undefined; after: readonly Diagnostic[] };

/**
 * The applier `approve` makes (`approvalApplier` around the write), the result of a written change followed by its error
 * report. The file opens before the approval request, so the time the user takes to decide is time the language service
 * has. The errors from before are read as part of the request, once accepted: what the applier checks after it, such as
 * unsaved changes, is checked after that wait, and Stop during it cancels the change. A change that was not written, and
 * a write a script made, whose result is a value the script reads, are passed on unchanged. So is any change when
 * `diagnostics` fails: the report never turns a written change into an error.
 */
export function reportingApplier(
  approve: (requestApproval: ToolContext["requestApproval"]) => ChangeApplier,
  options: {
    roots: readonly WorkspaceRoot[];
    diagnostics: FileDiagnostics;
    context: Pick<ToolContext, "signal" | "fromScript" | "requestApproval">;
    timing?: WatchTiming;
  },
): ChangeApplier {
  const { roots, diagnostics, context, timing } = options;
  if (context.fromScript) return approve(context.requestApproval);
  return async (change) => {
    // [>]: A change of line breaks alone adds no error, and its reports could not be told from those before the write.
    if (change.before !== undefined && editorText(change.before) === editorText(change.after)) {
      return approve(context.requestApproval)(change);
    }
    const watch = new ErrorWatch(diagnostics, change, context.signal, timing);
    const requestApproval = async (request: ApprovalRequest): Promise<Decision> => {
      const decision = await context.requestApproval(request);
      if (decision.kind !== "accept") return decision;
      await watch.takeBefore();
      return context.signal.aborted ? { kind: "cancel" } : decision;
    };
    watch.start();
    try {
      const result = await approve(requestApproval)(change);
      if (result.written === undefined) return result;
      const errors = await watch.errorsAfter();
      const report = errors && describeErrors(errors, change, workspacePath(roots, change.target) ?? change.path);
      return report === undefined ? result : { ...result, text: `${result.text}\n${report}` };
    } finally {
      watch.dispose();
    }
  };
}

/**
 * Follows the errors of `change`'s file across its write: `start`, then `takeBefore` right before the write, then
 * `errorsAfter`, then `dispose`, whatever happened. The errors of `ASKED_LANGUAGES` are asked for, each time once the
 * editor holds the text they are about. Those of another language come as diagnostics changes, which carry no version of
 * the text they are about: a change counts for the text the editor holds at that moment, so one that comes before the
 * editor has reloaded the file says nothing of the new text. Nothing here throws: a port that fails is logged, and the
 * errors are unknown. So are they once `signal` aborts.
 */
export class ErrorWatch {
  /** The language of the file as it was before the write, once loaded; `undefined` when that failed. */
  private opened: Promise<string | undefined> = Promise.resolve(undefined);
  /** The text the last diagnostics change was about. */
  private analyzed: string | undefined;
  /** No diagnostic changed for `quietMs`. */
  private quiet = true;
  private failed = false;
  private before: readonly Diagnostic[] | undefined;
  private cancelQuiet: () => void = () => {};
  private readonly stopListening: (() => void)[] = [];
  /** Checks again what `until` waits for. */
  private wake: () => void = () => {};
  /** Ends the current `bounded` wait. */
  private end: () => void = () => {};

  constructor(
    private readonly port: FileDiagnostics,
    private readonly change: PlannedChange,
    private readonly signal: AbortSignal,
    private readonly timing: WatchTiming = TIMING,
  ) {}

  /** Listen, and open an existing file. Diagnostics already held for a file the editor has loaded count as settled. */
  start(): void {
    const { target, before } = this.change;
    try {
      this.stopListening.push(this.port.onDiagnostics(target, () => this.changed()));
      this.stopListening.push(this.port.onText(target, () => this.wake()));
      if (before === undefined) return;
      if (this.port.read(target).length > 0) this.analyzed = this.shownText();
      this.opened = this.port.open(target).catch((error: unknown) => this.fail(error));
    } catch (error) {
      this.fail(error);
    }
  }

  /**
   * Keep the errors as they are right before the write: none for a new file, the answer for a language that is asked,
   * and for another only what has already settled.
   */
  async takeBefore(): Promise<void> {
    const { before } = this.change;
    if (before === undefined) this.before = [];
    else {
      this.before = await this.bounded(async (end) => {
        const language = await this.opened;
        // [!]: The file may open after the limit, once the wait after the write has begun: a wait set here would replace it.
        if (end.aborted) return undefined;
        if (language !== undefined && ASKED_LANGUAGES.has(language)) return this.ask(before, end);
        return this.settledOn(before) ? this.errors() : undefined;
      });
    }
  }

  /** The errors before and after the write; `undefined` when those of the new text are not known in time. */
  async errorsAfter(): Promise<FileErrors | undefined> {
    const after = await this.bounded(async (end) => {
      // [>]: A new file is loaded only now; one the editor dropped during a long approval is loaded again.
      const language = await this.port.open(this.change.target);
      if (language === NO_LANGUAGE) return undefined;
      if (ASKED_LANGUAGES.has(language)) return this.ask(this.change.after, end);
      await this.until(() => this.settledOn(this.change.after));
      return this.errors();
    });
    return after && { before: this.before, after };
  }

  dispose(): void {
    this.cancelQuiet();
    for (const stop of this.stopListening) {
      try {
        stop();
      } catch (error) {
        this.fail(error);
      }
    }
  }

  /** The errors of `text`, asked for once the editor holds it. */
  private async ask(text: string, end: AbortSignal): Promise<readonly Diagnostic[] | undefined> {
    const wanted = editorText(text);
    // [!]: The `await` lets every other listener see the new text first: the TypeScript extension is one of them, and it
    // answers about the text it has seen.
    await this.until(() => this.shownText() === wanted);
    return end.aborted ? undefined : this.port.ask(this.change.target, end);
  }

  /** What `work` gives; `undefined` when it fails, or has not ended by `limitMs` or the abort of `signal`. */
  private async bounded<T>(work: (end: AbortSignal) => Promise<T | undefined>): Promise<T | undefined> {
    if (this.failed || this.signal.aborted) return undefined;
    const controller = new AbortController();
    const end = () => controller.abort();
    const ended = new Promise<undefined>((resolve) => {
      controller.signal.addEventListener("abort", () => resolve(undefined), { once: true });
    });
    this.end = end;
    this.signal.addEventListener("abort", end, { once: true });
    const cancelLimit = this.timing.setTimer(end, this.timing.limitMs);
    try {
      return await Promise.race([work(controller.signal), ended]);
    } catch (error) {
      this.fail(error);
      return undefined;
    } finally {
      cancelLimit();
      this.signal.removeEventListener("abort", end);
      this.wake = () => {};
      this.end = () => {};
    }
  }

  /** Resolves once `met`, checked now and at each `wake`. */
  private until(met: () => boolean): Promise<void> {
    return new Promise((resolve, reject) => {
      this.wake = () => {
        try {
          if (met()) resolve();
        } catch (error) {
          reject(error);
        }
      };
      this.wake();
    });
  }

  private changed(): void {
    try {
      this.analyzed = this.shownText();
    } catch (error) {
      this.fail(error);
      return;
    }
    this.quiet = false;
    this.cancelQuiet();
    this.cancelQuiet = this.timing.setTimer(() => {
      this.quiet = true;
      this.wake();
    }, this.timing.quietMs);
  }

  private settledOn(text: string): boolean {
    const wanted = editorText(text);
    return this.quiet && this.analyzed === wanted && this.shownText() === wanted;
  }

  private shownText(): string | undefined {
    const text = this.port.text(this.change.target);
    return text === undefined ? undefined : editorText(text);
  }

  private errors(): Diagnostic[] {
    return this.port.read(this.change.target).filter((diagnostic) => diagnostic.severity === "error");
  }

  private fail(error: unknown): undefined {
    console.error("broke-code: could not read the errors of a written file", this.change.target, error);
    this.failed = true;
    this.end();
  }
}

/** `text` as an editor holds it, for comparison: no byte order mark, and one kind of line break. */
function editorText(text: string): string {
  return text.replace(/^\uFEFF/, "").replace(/\r\n|\r/g, "\n");
}

/**
 * The report of `errors` in the file at `path`, model-facing, or `undefined` when there is nothing to say: no error, or
 * none that is new. Without the errors from before the change, none is called new.
 */
function describeErrors({ before, after }: FileErrors, change: PlannedChange, path: string): string | undefined {
  const sorted = [...after].sort((a, b) => a.line - b.line || a.character - b.character);
  const listed = before === undefined ? sorted : newErrors(before, sorted, change);
  if (listed.length === 0) return undefined;
  const lead =
    before === undefined
      ? "Errors VS Code reports in this file (some may have been there before the change)"
      : "New errors VS Code reports in this file since the change";
  const lines = [`${lead}: ${listed.length}`];
  for (const error of listed.slice(0, MAX_REPORTED_ERRORS)) lines.push(problemLine({ ...error, path }));
  const more = listed.length - MAX_REPORTED_ERRORS;
  if (more > 0) lines.push(`[${more} more ${more === 1 ? "error" : "errors"} not shown]`);
  const kept = after.length - listed.length;
  if (kept > 0) lines.push(`Errors already there before the change: ${kept}`);
  return lines.join("\n");
}

/**
 * The errors of `after`, in file order, that `before` does not account for, one for one. Never matched by line number,
 * since a change moves the lines below it: first by message, source, and the text of their own line, then the rest by
 * message and source, for a line the change rewrote. Of errors that read the same, the later one counts as new.
 */
function newErrors(before: readonly Diagnostic[], after: readonly Diagnostic[], change: PlannedChange): Diagnostic[] {
  const oldLines = editorText(change.before ?? "").split("\n");
  const newLines = editorText(change.after).split("\n");
  const wording = ({ message, source }: Diagnostic) => JSON.stringify([message, source]);
  const inLine = (lines: string[]) => (error: Diagnostic) => JSON.stringify([wording(error), lines[error.line]]);
  const sameLine = unmatched(before, after, inLine(oldLines), inLine(newLines));
  return unmatched(sameLine.before, sameLine.after, wording, wording).after;
}

/** What is left of `before` and `after` once each error of `after` has taken one of `before` with an equal key. */
function unmatched(
  before: readonly Diagnostic[],
  after: readonly Diagnostic[],
  beforeKey: (error: Diagnostic) => string,
  afterKey: (error: Diagnostic) => string,
): { before: Diagnostic[]; after: Diagnostic[] } {
  const known = new Map<string, Diagnostic[]>();
  for (const error of before) {
    const same = known.get(beforeKey(error));
    if (same) same.push(error);
    else known.set(beforeKey(error), [error]);
  }
  const left = after.filter((error) => known.get(afterKey(error))?.pop() === undefined);
  return { before: [...known.values()].flat(), after: left };
}
