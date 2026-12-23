import { afterAll, beforeAll, describe, expect, spyOn, test } from "bun:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CapturedOutput, MAX_OUTPUT_FILES, TemporaryOutputFiles } from "./commandOutput";

const MIB = 1024 * 1024;

let base: string;
beforeAll(() => {
  base = realpathSync(mkdtempSync(join(tmpdir(), "broke-code-output-")));
});
afterAll(() => rmSync(base, { recursive: true, force: true }));

/** `bytes` captured in chunks of `size`. */
function captured(bytes: Buffer | string, size = 65_536): CapturedOutput {
  const all = Buffer.from(bytes);
  const output = new CapturedOutput();
  for (let at = 0; at < all.length; at += size) output.push(all.subarray(at, at + size));
  return output;
}

/** Output files kept in memory: what was saved, under a made-up path. */
function memoryOutputFiles() {
  const saved: Buffer[] = [];
  return {
    saved,
    root: () => "/out",
    save: (stream: string, bytes: Uint8Array) => {
      saved.push(Buffer.from(bytes));
      return `/out/${stream}.txt`;
    },
  };
}

const numbered = (from: number, to: number) =>
  Array.from({ length: to - from + 1 }, (_, index) => String(from + index)).join("\n");

describe("CapturedOutput", () => {
  test("shows 2,000 lines whole and saves nothing", () => {
    const files = memoryOutputFiles();
    expect(captured(`${numbered(1, 2000)}\n`).section("stdout", files)).toBe(`stdout:\n${numbered(1, 2000)}`);
    expect(files.saved).toEqual([]);
  });

  test("shows the first 500 and last 1,500 of 2,001 lines, and saves them all", () => {
    const files = memoryOutputFiles();
    const text = `${numbered(1, 2001)}\n`;
    expect(captured(text).section("stdout", files)).toBe(
      `stdout:\n${numbered(1, 500)}\n[truncated: 1 line left out here; read_file and search (they cut very long lines) can open the whole stdout saved in /out/stdout.txt]\n${numbered(502, 2001)}`,
    );
    expect(files.saved.map(String)).toEqual([text]);
  });

  test("without output files, or when the save fails, names no path", () => {
    const shown = `stderr:\n${numbered(1, 500)}\n[truncated: 1000 lines left out here]\n${numbered(1501, 3000)}`;
    expect(captured(numbered(1, 3000)).section("stderr", undefined)).toBe(shown);
    const failing = { root: () => undefined, save: () => undefined };
    expect(captured(numbered(1, 3000)).section("stderr", failing)).toBe(shown);
  });

  test("an output holding a NUL byte is not saved: read_file would refuse the file as binary", () => {
    const files = memoryOutputFiles();
    expect(captured(`\0${"x\n".repeat(3000)}`).section("stdout", files)).toContain("lines left out here]");
    expect(files.saved).toEqual([]);
  });

  test("shows an output of exactly 1 MiB whole, and cuts one byte more", () => {
    const files = memoryOutputFiles();
    const line = "x".repeat(MIB);
    expect(captured(line).section("stdout", files)).toBe(`stdout:\n${line}`);
    expect(files.saved).toEqual([]);
    expect(captured(`${line}x`).section("stdout", files)).toContain("\n[truncated: 1 line left out or cut here;");
    expect(files.saved).toHaveLength(1);
  });

  test("keeps the start and the end of one huge line, and says where bytes were dropped", () => {
    const files = memoryOutputFiles();
    const shown = captured(`START${"x".repeat(5 * MIB)}END\n`)
      .section("stdout", files)
      .split("\n");
    expect(shown).toHaveLength(4);
    expect(shown[1]).toStartWith("STARTxxx");
    expect(shown[2]).toBe(
      "[truncated: 1 line left out or cut here; read_file and search (they cut very long lines) can open the start and end of stdout, at most 1 MiB, saved in /out/stdout.txt]",
    );
    expect(shown[3]).toEndWith("xxxEND");
    const saved = files.saved[0]!;
    expect(saved.length).toBeLessThanOrEqual(MIB);
    const [start, note, end] = saved.toString().split("\n") as [string, string, string];
    expect([start, end]).toEqual([shown[1]!, shown[3]!]);
    expect(note).toBe(`[${5 * MIB + 9 - start.length - end.length - 1} bytes left out here]`);
  });

  test.each([1, 7, 1000, 65_536, 3 * MIB])("counts the lines left out past 1 MiB, in chunks of %d bytes", (size) => {
    // [>]: 1,000-byte lines: the byte cap leaves fewer than 500 and 1,500 whole ones, and cuts one on each side.
    const total = 3000;
    const text = Array.from({ length: total }, (_, index) => `${index + 1}:`.padEnd(999, "x")).join("\n");
    const lines = captured(`${text}\n`, size).section("stdout", undefined).split("\n").slice(1);
    const at = lines.findIndex((line) => line.startsWith("[truncated:"));
    const whole = lines.filter((line) => line.length === 999).length;
    expect(lines[at]).toBe(`[truncated: ${total - whole} lines left out or cut here]`);
    expect(lines[0]).toStartWith("1:");
    expect(lines.at(-1)).toStartWith("3000:");
    // [>]: Every line but the two at the cut is whole.
    expect(lines).toHaveLength(whole + 3);
  });

  test("a cut that falls on line ends shows whole lines only, and counts them exactly", () => {
    // [>]: 4 KiB lines, line breaks included, put a line end at 256 KiB. The last line is 128 bytes shorter, so the end
    // part, which gives up 128 bytes, starts on one too.
    const line = (index: number) => `${index}:`.padEnd(index === 1000 ? 3967 : 4095, "x");
    const text = Array.from({ length: 1000 }, (_, index) => line(index + 1)).join("\n");
    const lines = captured(`${text}\n`).section("stdout", undefined).split("\n").slice(1);
    expect(lines).toHaveLength(64 + 1 + 192);
    expect(lines[63]).toBe(line(64));
    expect(lines[64]).toBe("[truncated: 744 lines left out or cut here]");
    expect(lines[65]).toBe(line(809));
  });

  test.each([
    ["two-byte", "é"],
    ["three-byte", "€"],
    ["four-byte", "😀"],
  ])("cuts between %s characters on both sides, wherever the cuts land", (_case, character) => {
    const width = Buffer.byteLength(character);
    for (let before = 0; before < width; before++) {
      for (let after = 0; after < width; after++) {
        const files = memoryOutputFiles();
        const text = `${"a".repeat(before)}${character.repeat(Math.ceil((2 * MIB) / width))}${"b".repeat(after)}`;
        const [, start, , end] = captured(text).section("stdout", files).split("\n") as [
          string,
          string,
          string,
          string,
        ];
        expect(start.replaceAll(character, "")).toBe("a".repeat(before));
        expect(end.replaceAll(character, "")).toBe("b".repeat(after));
        expect(files.saved[0]!.toString()).not.toContain("\uFFFD");
      }
    }
  });

  test("holds 1 MiB whatever is written, in one buffer the chunks never add to", () => {
    const output = new CapturedOutput();
    const chunk = Buffer.alloc(65_536, "y\n");
    expect(output.heldBytes).toBe(0);
    for (let written = 0; written < 64 * MIB; written += chunk.length) {
      output.push(chunk);
      expect(output.heldBytes).toBe(MIB);
    }
    expect(output.section("stdout", undefined)).toContain(`[truncated: ${32 * MIB - 2000} lines left out or cut here]`);
  });
});

describe("TemporaryOutputFiles", () => {
  test("makes a private folder on first need, by its real path, with private files", () => {
    const parent = join(base, "first");
    mkdirSync(parent);
    const files = new TemporaryOutputFiles(parent);
    expect(files.root()).toBeUndefined();
    expect(readdirSync(parent)).toEqual([]);
    const path = files.save("stdout", Buffer.from("kept\n"))!;
    const root = files.root()!;
    expect(realpathSync(root)).toBe(root);
    expect(path).toStartWith(`${root}/stdout-`);
    expect(statSync(root).mode & 0o777).toBe(0o700);
    expect(statSync(path).mode & 0o777).toBe(0o600);
    expect(readFileSync(path, "utf8")).toBe("kept\n");
    files.dispose();
  });

  test("the same output gets the same path, so a failure repeated by the model still reads as the same", () => {
    const files = new TemporaryOutputFiles(base);
    const path = files.save("stdout", Buffer.from("same"))!;
    expect(files.save("stdout", Buffer.from("same"))).toBe(path);
    expect(files.save("stderr", Buffer.from("same"))).not.toBe(path);
    files.dispose();
  });

  test("keeps the newest files only, one saved again counting as new", () => {
    const files = new TemporaryOutputFiles(base);
    const save = (index: number) => files.save("stdout", Buffer.from(`output ${index}`))!;
    const paths = Array.from({ length: MAX_OUTPUT_FILES }, (_, index) => save(index));
    save(0);
    const last = save(MAX_OUTPUT_FILES);
    expect(readdirSync(files.root()!)).toHaveLength(MAX_OUTPUT_FILES);
    expect([paths[0]!, paths[1]!, paths[2]!, last].map((path) => existsSync(path))).toEqual([true, false, true, true]);
    files.dispose();
  });

  test("dispose removes the folder, and a command that ends later makes no other", () => {
    const parent = join(base, "disposed");
    mkdirSync(parent);
    const files = new TemporaryOutputFiles(parent);
    files.save("stdout", Buffer.from("kept"));
    files.dispose();
    expect(readdirSync(parent)).toEqual([]);
    expect(files.root()).toBeUndefined();
    expect(files.save("stdout", Buffer.from("late"))).toBeUndefined();
    expect(readdirSync(parent)).toEqual([]);
  });

  test("a folder removed or swapped for a symlink is never written through: a new one is made", () => {
    const files = new TemporaryOutputFiles(base);
    files.save("stdout", Buffer.from("one"));
    const first = files.root()!;
    const elsewhere = join(base, "elsewhere");
    mkdirSync(elsewhere);
    rmSync(first, { recursive: true });
    symlinkSync(elsewhere, first);
    const path = files.save("stdout", Buffer.from("two"))!;
    expect(files.root()).not.toBe(first);
    expect(readFileSync(path, "utf8")).toBe("two");
    expect(readdirSync(elsewhere)).toEqual([]);
    files.dispose();
  });

  test("a save that fails gives no path and logs the cause", () => {
    const notFolder = join(base, "not-a-folder");
    writeFileSync(notFolder, "");
    const log = spyOn(console, "error").mockImplementation(() => {});
    try {
      expect(new TemporaryOutputFiles(notFolder).save("stdout", Buffer.from("kept"))).toBeUndefined();
      expect(log).toHaveBeenCalledTimes(1);
      expect(String(log.mock.calls[0]?.[1])).toContain("ENOTDIR");
    } finally {
      log.mockRestore();
    }
  });
});
