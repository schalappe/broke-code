import { afterAll, afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import {
  ALWAYS_RUN_KEY,
  type AlwaysRunEntry,
  type AlwaysRunPickItem,
  alwaysRunEntries,
  forgetAlwaysRun,
  isAlwaysRun,
  MAX_ALWAYS_RUN,
  manageAlwaysRun,
  rememberAlwaysRun,
} from "./alwaysRun";
import type { SettingMode } from "./approval";
import { ChatController, type ChoiceStore } from "./chatController";
import { memoryFiles } from "./conversationFixture";
import { ConversationStore } from "./conversationStore";
import { DEFAULT_DENIED_COMMANDS, SANDBOX_NOTE } from "./fullAccess";
import type { ChatState } from "./protocol";
import { ProviderSupport } from "./providerSupport";
import { workspaceToolRunner } from "./toolRunner";
import { approvalApplier, fileApplier } from "./writeTools";

/**
 * A memento as VS Code's: the value is in memory at once. While `failing()`, the write then rejects and the value stays
 * in memory, as the editor's does.
 */
function memento(failing: () => boolean = () => false): ChoiceStore {
  const values = new Map<string, unknown>();
  return {
    get: <T>(key: string) => values.get(key) as T | undefined,
    update: async (key, value) => {
      values.set(key, value);
      if (failing()) throw new Error("disk full");
    },
  };
}

/** A memento whose next always-run save after `hold()` stays pending until `succeed()` or `fail()`. */
function heldMemento() {
  const inner = memento();
  const gate = Promise.withResolvers<void>();
  let holding = false;
  const store: ChoiceStore = {
    get: inner.get,
    update: async (key, value) => {
      await inner.update(key, value);
      if (!holding || key !== ALWAYS_RUN_KEY) return;
      holding = false;
      await gate.promise;
    },
  };
  return {
    store,
    hold: () => {
      holding = true;
    },
    succeed: () => gate.resolve(),
    fail: () => gate.reject(new Error("disk full")),
  };
}

const bunTest: AlwaysRunEntry = { command: "bun test", cwd: "/ws" };

describe("the always-run commands", () => {
  test("an entry survives a round trip through the store and matches the exact pair only", async () => {
    const store = memento();
    expect(alwaysRunEntries(store)).toEqual([]);
    await rememberAlwaysRun(store, bunTest);
    await rememberAlwaysRun(store, bunTest);
    expect(alwaysRunEntries(store)).toEqual([bunTest]);
    expect(isAlwaysRun(store, bunTest)).toBe(true);
    for (const command of ["bun test ", " bun test", "bun  test", "bun test src", "Bun test", "bun"]) {
      expect(isAlwaysRun(store, { command, cwd: "/ws" })).toBe(false);
    }
    expect(isAlwaysRun(store, { command: "bun test", cwd: "/ws/sub" })).toBe(false);
    await forgetAlwaysRun(store, [bunTest]);
    expect(alwaysRunEntries(store)).toEqual([]);
  });

  test("a value or an entry of another shape is no entry, and the next save replaces it", async () => {
    const store = memento();
    for (const value of [null, "bun test", 3, true, { command: "bun test", cwd: "/ws" }]) {
      await store.update(ALWAYS_RUN_KEY, value);
      expect(alwaysRunEntries(store)).toEqual([]);
    }
    const broken = [
      null,
      "bun test",
      { command: "bun test" },
      { command: 1, cwd: "/ws" },
      { command: "ls", cwd: null },
    ];
    await store.update(ALWAYS_RUN_KEY, [...broken, bunTest]);
    expect(alwaysRunEntries(store)).toEqual([bunTest]);
    const ls = { command: "ls", cwd: "/ws" };
    await rememberAlwaysRun(store, ls);
    expect(store.get<unknown>(ALWAYS_RUN_KEY)).toEqual([bunTest, ls]);
  });

  test("keeps the 50 latest entries", async () => {
    const store = memento();
    for (let i = 0; i <= MAX_ALWAYS_RUN; i++) await rememberAlwaysRun(store, { command: `echo ${i}`, cwd: "/ws" });
    const commands = alwaysRunEntries(store).map((entry) => entry.command);
    expect(commands).toHaveLength(50);
    expect([commands[0], commands.at(-1)]).toEqual(["echo 1", "echo 50"]);
  });

  test("a failed save rejects and leaves no entry behind in memory", async () => {
    const store = memento(() => true);
    await expect(rememberAlwaysRun(store, bunTest)).rejects.toThrow("disk full");
    expect(isAlwaysRun(store, bunTest)).toBe(false);
  });

  test("a failed save or removal leaves the list as it was, the oldest of 50 entries included", async () => {
    let failing = false;
    const store = memento(() => failing);
    for (let i = 0; i < MAX_ALWAYS_RUN; i++) await rememberAlwaysRun(store, { command: `echo ${i}`, cwd: "/ws" });
    const before = alwaysRunEntries(store);
    failing = true;
    await expect(rememberAlwaysRun(store, bunTest)).rejects.toThrow("disk full");
    expect(alwaysRunEntries(store)).toEqual(before);
    await expect(forgetAlwaysRun(store, before.slice(0, 1))).rejects.toThrow("disk full");
    expect(alwaysRunEntries(store)).toEqual(before);
  });

  test("a removal asked while a save is pending runs after it, so the save's failure does not undo it", async () => {
    const held = heldMemento();
    const ls = { command: "ls", cwd: "/ws" };
    await rememberAlwaysRun(held.store, ls);
    held.hold();
    const saving = rememberAlwaysRun(held.store, bunTest);
    const removing = forgetAlwaysRun(held.store, [ls]);
    held.fail();
    await expect(saving).rejects.toThrow("disk full");
    await removing;
    expect(alwaysRunEntries(held.store)).toEqual([]);
  });
});

describe("managing the always-run commands", () => {
  const l10n = {
    t: (message: string, ...args: (string | number | boolean)[]) =>
      message.replace(/\{(\d+)\}/g, (_, index) => String(args[Number(index)])),
  };
  /** Ports that pick what `choose` returns of the items shown, recording the items and the messages. */
  function ports(choose: (items: AlwaysRunPickItem[]) => AlwaysRunPickItem[] | undefined) {
    const seen = { items: [] as AlwaysRunPickItem[][], info: [] as string[], errors: [] as string[] };
    return {
      seen,
      pick: async (items: AlwaysRunPickItem[]) => {
        seen.items.push(items);
        return choose(items);
      },
      showInfo: (message: string) => void seen.info.push(message),
      showError: (message: string) => void seen.errors.push(message),
    };
  }

  test("lists each command with its folder and removes the picked ones only", async () => {
    const store = memento();
    const dated = { command: "echo $(date) $(git log)", cwd: "/ws/sub" };
    await rememberAlwaysRun(store, bunTest);
    await rememberAlwaysRun(store, dated);
    const host = ports((items) => items.slice(0, 1));
    await manageAlwaysRun(store, host, l10n);
    // [>]: `$(date)` would show as an icon: the editor reads the backslash as "show it as text".
    expect(host.seen.items[0]!.map(({ label, description }) => [label, description])).toEqual([
      ["bun test", "/ws"],
      ["echo \\$(date) $(git log)", "/ws/sub"],
    ]);
    expect(alwaysRunEntries(store)).toEqual([dated]);
    expect(host.seen.errors).toEqual([]);
  });

  test("dismissed, it removes nothing; with no entry, it says so and opens no list", async () => {
    const store = memento();
    await rememberAlwaysRun(store, bunTest);
    await manageAlwaysRun(
      store,
      ports(() => undefined),
      l10n,
    );
    expect(alwaysRunEntries(store)).toEqual([bunTest]);
    const empty = ports(() => undefined);
    await manageAlwaysRun(memento(), empty, l10n);
    expect(empty.seen.items).toEqual([]);
    expect(empty.seen.info).toEqual(["No command is always run in this workspace."]);
  });

  test("a removal that fails is shown", async () => {
    let failing = false;
    const store = memento(() => failing);
    await rememberAlwaysRun(store, bunTest);
    failing = true;
    const host = ports((items) => items);
    const logged = spyOn(console, "error").mockImplementation(() => {});
    await manageAlwaysRun(store, host, l10n);
    logged.mockRestore();
    expect(host.seen.errors).toEqual(["Could not remove the always-run commands: Error: disk full"]);
  });
});

/** Replies still to send, by path prefix, one per chat request. */
const scripts = new Map<string, string[]>();
const server = Bun.serve({
  port: 0,
  async fetch(request) {
    const path = new URL(request.url).pathname;
    if (path.endsWith("/models")) return Response.json({ data: [{ id: "m" }] });
    const content = scripts.get(path.split("/")[1]!)?.shift();
    if (content === undefined) return new Response("script exhausted", { status: 500 });
    return new Response(`data: ${JSON.stringify({ choices: [{ delta: { content } }] })}\n\ndata: [DONE]\n\n`, {
      headers: { "content-type": "text/event-stream" },
    });
  },
});
afterAll(() => server.stop(true));

describe("ChatController always-run commands", () => {
  let dir = "";
  let outsideDir = "";
  beforeEach(() => {
    dir = realpathSync(mkdtempSync(join(tmpdir(), "broke-code-always-")));
    // [>]: In the home folder, outside every folder the sandbox lets a command write (the temporary ones are).
    outsideDir = mkdtempSync(join(realpathSync(homedir()), ".broke-code-always-"));
  });
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
    rmSync(outsideDir, { recursive: true, force: true });
  });

  let count = 0;
  const commandCall = (command: string, cwd?: string) =>
    `<run_command>\n<command>\n${command}\n</command>\n${cwd === undefined ? "" : `<cwd>${cwd}</cwd>\n`}</run_command>`;
  const append = "echo ran >> ran.txt";
  const runs = (folder = dir) => {
    const file = join(folder, "ran.txt");
    return existsSync(file) ? readFileSync(file, "utf8").split("\n").length - 1 : 0;
  };

  /** Controller over the temporary workspace whose turns send `replies`, on the runner the extension uses. */
  async function chat(
    replies: string[],
    options: { mode?: () => SettingMode; store?: ChoiceStore; denied?: () => string[]; codeMode?: boolean } = {},
  ) {
    const prefix = `always-${count++}`;
    scripts.set(prefix, [...replies]);
    const store = options.store ?? memento();
    const controller = new ChatController({
      apiKeys: { get: async () => undefined },
      workspaceState: store,
      publish: () => {},
      mentions: {
        read: async (path) => {
          throw new Error(`unexpected mention ${path}`);
        },
      },
      store: new ConversationStore(memoryFiles()),
      providerSupport: new ProviderSupport(),
      tools: workspaceToolRunner(
        () => [{ name: "ws", path: dir }],
        { ripgrepCandidates: [] },
        (roots, { requestApproval }) =>
          approvalApplier(
            fileApplier(roots),
            {
              preview: async () => ({ show: async () => {}, close: async () => {} }),
              hasUnsavedChanges: async () => false,
            },
            requestApproval,
          ),
        () => ({ shell: "/bin/sh", timeoutMs: 10_000 }),
        false,
      ),
      instructions: { read: async () => [] },
      skills: { read: async () => ({ skills: [], warnings: [] }) },
      settingMode: options.mode ?? (() => "ask"),
      deniedCommands: () => [...DEFAULT_DENIED_COMMANDS, ...(options.denied?.() ?? [])],
      ...(options.codeMode
        ? {
            codeMode: {
              scriptEnv: async () => ({ runtime: [realpathSync(process.execPath)], environment: {}, readable: [] }),
            },
          }
        : {}),
    });
    const state = () => controller.snapshot;
    controller.setProviders({
      providers: [{ name: "Agent", baseUrl: `http://localhost:${server.port}/${prefix}/v1` }],
      skipped: [],
    });
    await until(state, (s) => s.model === "m");
    /** The approval request open now. */
    const asked = async () => {
      await until(state, (s) => s.approval !== undefined);
      return state().approval!;
    };
    const steps = () => state().entries.filter((entry) => entry.role === "tool");
    return { controller, state, store, asked, steps };
  }

  async function until(state: () => ChatState, predicate: (state: ChatState) => boolean): Promise<void> {
    for (let waited = 0; !predicate(state()); waited += 5) {
      if (waited > 4000) throw new Error(`timed out; state: ${JSON.stringify(state())}`);
      await Bun.sleep(5);
    }
  }

  test.each(["ask", "autoEdit"] as const)(
    "in %s, Always run runs the command now and later without asking, also after a reload",
    async (mode) => {
      const { controller, asked, steps, store } = await chat([commandCall(append), commandCall(append), "Done."], {
        mode: () => mode,
      });
      const turn = controller.send("go");
      const approval = await asked();
      expect(approval).toMatchObject({ kind: "command", summary: append, alwaysRun: true });
      expect(await controller.alwaysRun(approval.id)).toEqual({ kind: "remembered" });
      // [>]: The send settles with no other click: a second request would keep it waiting.
      await turn;
      expect(steps().map((step) => [step.status, step.approval])).toEqual([
        ["ok", "accepted"],
        ["ok", "auto"],
      ]);
      expect(runs()).toBe(2);
      expect(alwaysRunEntries(store)).toEqual([{ command: append, cwd: dir }]);

      const reloaded = await chat([commandCall(append), "Done."], { mode: () => mode, store });
      await reloaded.controller.send("again");
      expect(reloaded.steps().map((step) => step.approval)).toEqual(["auto"]);
      expect(runs()).toBe(3);
    },
  );

  test("the clicked run and the later ones stay in the sandbox, and their error says so; Run does not", async () => {
    const outside = join(outsideDir, "out.txt");
    const command = `echo out > '${outside}'`;
    const { controller, asked, steps, store } = await chat([commandCall(command), commandCall(command), "Done."]);
    const turn = controller.send("go");
    await controller.alwaysRun((await asked()).id);
    await turn;
    expect(existsSync(outside)).toBe(false);
    for (const step of steps()) {
      expect(step.status).toBe("error");
      expect(step.text).toContain(`\n${SANDBOX_NOTE}`);
    }
    expect(steps().map((step) => step.approval)).toEqual(["accepted", "auto"]);

    await forgetAlwaysRun(store, alwaysRunEntries(store));
    const once = await chat([commandCall(command), "Done."], { store });
    const onceTurn = once.controller.send("go");
    once.controller.approve((await once.asked()).id);
    await onceTurn;
    expect(existsSync(outside)).toBe(true);
    expect(alwaysRunEntries(store)).toEqual([]);
  });

  test("another text or another folder asks; the folder is its real path, however the model names it", async () => {
    mkdirSync(join(dir, "sub"));
    symlinkSync(join(dir, "sub"), join(dir, "link"));
    const { controller, asked, state, steps, store } = await chat([
      commandCall(append, "link"),
      commandCall(append, "sub"),
      commandCall(append),
      commandCall(`${append}; true`, "sub"),
      "Done.",
    ]);
    const turn = controller.send("go");
    await controller.alwaysRun((await asked()).id);
    expect(alwaysRunEntries(store)).toEqual([{ command: append, cwd: join(dir, "sub") }]);
    const elsewhere = await asked();
    expect(elsewhere.summary).toBe(append);
    expect(steps().map((step) => step.approval)).toEqual(["accepted", "auto"]);
    controller.reject(elsewhere.id);
    await until(state, (s) => s.approval !== undefined && s.approval.id !== elsewhere.id);
    const longer = state().approval!;
    expect(longer.summary).toBe(`${append}; true`);
    controller.reject(longer.id);
    await turn;
    expect([runs(), runs(join(dir, "sub"))]).toEqual([0, 2]);
  });

  test.each(["sudo", "echo"])(
    "a command `%s` denies is not offered, and a forged message does nothing",
    async (entry) => {
      const command = `${entry} ran`;
      const { controller, asked, state, store, steps } = await chat([commandCall(command), "Done."], {
        denied: () => ["echo"],
      });
      const turn = controller.send("go");
      const approval = await asked();
      expect(approval.alwaysRun).toBeUndefined();
      expect(await controller.alwaysRun(approval.id)).toEqual({ kind: "ignored" });
      expect(state().approval?.id).toBe(approval.id);
      expect(alwaysRunEntries(store)).toEqual([]);
      controller.reject(approval.id);
      await turn;
      expect(steps().map((step) => step.approval)).toEqual(["rejected"]);
    },
  );

  test("a stored command the list denies now asks as today", async () => {
    const store = memento();
    await rememberAlwaysRun(store, { command: append, cwd: dir });
    const { controller, asked } = await chat([commandCall(append), "Done."], { store, denied: () => ["echo"] });
    const turn = controller.send("go");
    const approval = await asked();
    expect(approval.alwaysRun).toBeUndefined();
    expect(runs()).toBe(0);
    controller.approve(approval.id);
    await turn;
    expect(runs()).toBe(1);
  });

  test("a command denied while its request is open is refused at the click, and the action goes", async () => {
    let denied: string[] = [];
    const { controller, asked, state, store } = await chat([commandCall(append), "Done."], { denied: () => denied });
    const turn = controller.send("go");
    const approval = await asked();
    expect(approval.alwaysRun).toBe(true);
    denied = ["echo"];
    expect(await controller.alwaysRun(approval.id)).toEqual({ kind: "ignored" });
    expect(state().approval).toMatchObject({ id: approval.id, summary: append });
    expect(state().approval?.alwaysRun).toBeUndefined();
    expect(alwaysRunEntries(store)).toEqual([]);
    controller.stop();
    await turn;
    expect(runs()).toBe(0);
  });

  test("a failed save is reported, the command runs once, and it asks again", async () => {
    const { controller, asked, state, steps } = await chat([commandCall(append), commandCall(append), "Done."], {
      store: memento(() => true),
    });
    const logged = spyOn(console, "error").mockImplementation(() => {});
    const turn = controller.send("go");
    const first = await asked();
    expect(await controller.alwaysRun(first.id)).toEqual({ kind: "failed", cause: "Error: disk full" });
    await until(state, (s) => s.approval !== undefined && s.approval.id !== first.id);
    controller.reject(state().approval!.id);
    await turn;
    logged.mockRestore();
    expect(steps().map((step) => step.approval)).toEqual(["accepted", "rejected"]);
    expect(runs()).toBe(1);
  });

  /** A turn of two identical commands whose first is always run, its save held; settles as the second is called. */
  async function secondCallDuringSave() {
    const held = heldMemento();
    held.hold();
    const chatting = await chat([commandCall(append), commandCall(append), "Done."], { store: held.store });
    const { controller, asked, state, steps } = chatting;
    const turn = controller.send("go");
    const saving = controller.alwaysRun((await asked()).id);
    await until(state, (s) => {
      const last = s.entries.at(-1);
      return steps().length === 1 && last?.role === "assistant" && last.call !== undefined;
    });
    await Bun.sleep(100);
    // [>]: The clicked run did not wait for its save; the second call does, and neither runs nor asks.
    expect(runs()).toBe(1);
    expect(state().approval).toBeUndefined();
    return { ...chatting, held, turn, saving };
  }

  test("a call made while the save is pending waits for it, then asks when it failed", async () => {
    const { controller, asked, steps, held, turn, saving } = await secondCallDuringSave();
    const logged = spyOn(console, "error").mockImplementation(() => {});
    held.fail();
    expect(await saving).toEqual({ kind: "failed", cause: "Error: disk full" });
    controller.reject((await asked()).id);
    await turn;
    logged.mockRestore();
    expect(steps().map((step) => step.approval)).toEqual(["accepted", "rejected"]);
    expect(runs()).toBe(1);
  });

  test("a call made while the save is pending runs without asking once it is saved", async () => {
    const { steps, held, turn, saving } = await secondCallDuringSave();
    held.succeed();
    expect(await saving).toEqual({ kind: "remembered" });
    await turn;
    expect(steps().map((step) => step.approval)).toEqual(["accepted", "auto"]);
    expect(runs()).toBe(2);
  });

  test("Stop while a call waits for the save cancels it: nothing more runs or asks", async () => {
    const { controller, state, held, turn, saving } = await secondCallDuringSave();
    controller.stop();
    await turn;
    held.succeed();
    await saving;
    await Bun.sleep(50);
    expect(state().entries.at(-1)).toMatchObject({ role: "assistant", status: "stopped" });
    expect(state().approval).toBeUndefined();
    expect(runs()).toBe(1);
  });

  test("a script's request carries the folder its command names, whether Always run is offered or not", async () => {
    mkdirSync(join(dir, "sub"));
    const inSub = (command: string) =>
      `try { await run_command({ command: ${JSON.stringify(command)}, cwd: "sub" }); } catch {}`;
    const script = `<run_script>\n<code>\n${inSub(append)}\n${inSub("sudo ls")}\n</code>\n</run_script>`;
    const { controller, asked, state } = await chat([script, "Done."], { codeMode: true });
    const turn = controller.send("go");
    const first = await asked();
    expect(first).toMatchObject({ summary: append, cwd: "sub", alwaysRun: true });
    controller.reject(first.id);
    await until(state, (s) => s.approval !== undefined && s.approval.id !== first.id);
    const denied = state().approval!;
    expect(denied).toMatchObject({ summary: "sudo ls", cwd: "sub" });
    expect(denied.alwaysRun).toBeUndefined();
    controller.reject(denied.id);
    await turn;
  });

  test("a message for another request, or for a write, does nothing", async () => {
    const write = "<write_file>\n<path>a.txt</path>\n<content>\nx\n</content>\n</write_file>";
    const { controller, asked, state, store } = await chat([commandCall(append), write, "Done."]);
    const turn = controller.send("go");
    const { id } = await asked();
    expect(await controller.alwaysRun(id + 1)).toEqual({ kind: "ignored" });
    expect(state().approval?.id).toBe(id);
    controller.reject(id);
    await until(state, (s) => s.approval?.kind === "write");
    const change = state().approval!;
    expect(change.alwaysRun).toBeUndefined();
    for (const each of [id, change.id]) expect(await controller.alwaysRun(each)).toEqual({ kind: "ignored" });
    expect(state().approval?.id).toBe(change.id);
    controller.reject(change.id);
    await turn;
    expect(existsSync(join(dir, "a.txt"))).toBe(false);
    expect(alwaysRunEntries(store)).toEqual([]);
  });

  test("a script's command follows the same rule, and one remembered there covers a direct call", async () => {
    const script = `<run_script>\n<code>\nawait run_command({ command: ${JSON.stringify(append)} });\nawait run_command({ command: ${JSON.stringify(append)} });\n</code>\n</run_script>`;
    const { controller, asked, steps } = await chat([script, commandCall(append), "Done."], { codeMode: true });
    const turn = controller.send("go");
    const approval = await asked();
    expect(approval.alwaysRun).toBe(true);
    await controller.alwaysRun(approval.id);
    await turn;
    expect(steps().map((step) => [step.name, step.approval])).toEqual([
      ["run_command", "accepted"],
      ["run_command", "auto"],
      ["run_script", undefined],
      ["run_command", "auto"],
    ]);
    expect(runs()).toBe(3);
  });

  test("Plan runs no command, a stored one included", async () => {
    const store = memento();
    await rememberAlwaysRun(store, { command: append, cwd: dir });
    const { controller, state } = await chat([commandCall(append), "A plan."], { store });
    await controller.setMode("plan");
    await controller.send("plan it");
    expect(state().approval).toBeUndefined();
    expect(runs()).toBe(0);
  });
});
