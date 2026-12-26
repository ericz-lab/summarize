import { afterEach, describe, expect, test } from "bun:test";
import { chmodSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { run } from "../cli.ts";
import { Store } from "../src/db.ts";

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) { chmodSync(dir, 0o700); rmSync(dir, { recursive: true, force: true }); }
});

/** A library with a summarised page and a link still waiting; the app is stopped. */
function library() {
  const dir = mkdtempSync(join(tmpdir(), "summarize-cli-"));
  dirs.push(dir);
  const store = new Store(join(dir, "summarize.db"));
  const options = { length: "medium", language: "en" } as const;
  const page = store.create({ source_url: "https://example.com/tea", title: "On Tea", options, deadline_at: 0 });
  const text = `Water first.${"a".repeat(30_000)} Steep for three minutes. ${"b".repeat(2_000)} Steep again.`;
  store.update(page.id, { status: "done", kind: "web", summary: "Tea needs time.", extracted: text });
  const waiting = store.create({ source_url: "https://example.com/coffee", options, deadline_at: 0 });
  store.db.close();
  return { dir, id: String(page.id), text, waiting: String(waiting.id) };
}

describe("the Reader's command line", () => {
  test("lists the library and looks inside the texts", () => {
    const { dir, id } = library();
    expect(run(["list"], dir)).toStartWith("items: 2\n");
    const found = run(["list", "--q", "three MINUTES"], dir);
    expect(found).toStartWith("items: 1\n");
    expect(found).toContain(`${id} | web | done`);
    expect(run(["list", "coffee"], dir)).toStartWith("items: 1\n");
    expect(run(["list", "--limit", "1"], dir)).toStartWith("items: 1 of 2");
  });
  test("shows an item with its summary and the way to its text", () => {
    const { dir, id, text } = library();
    const shown = run(["show", id], dir);
    expect(shown).toContain("Tea needs time.");
    expect(shown).toContain(`${text.length} characters, read it with: bun cli.ts text ${id}`);
  });
  test("reads the full text part by part, without a gap", () => {
    const { dir, id, text } = library();
    const first = run(["text", id], dir), second = run(["text", id, "--from", "25000"], dir);
    expect(first).toContain(`the rest: bun cli.ts text ${id} --from 25000]`);
    expect(second).toContain("this is the end]");
    const body = (s: string) => s.slice(0, s.lastIndexOf("\n\n["));
    expect(body(first) + body(second)).toBe(text);
  });
  test("finds passages with their positions", () => {
    const { dir, id } = library();
    const found = run(["text", id, "--find", "steep"], dir);
    expect(found).toStartWith('"steep": 2 times');
    expect(found.match(/\[characters /g)?.length).toBe(2);
    expect(run(["text", id, "--find", "(cup"], dir)).toContain("is not in the text");
  });
  test("reads where nothing may be written", () => {
    const { dir, id } = library();
    chmodSync(dir, 0o500);
    expect(run(["show", id], dir)).toContain("On Tea");
  });
  test("says what is wrong", () => {
    const { dir, waiting } = library();
    expect(() => run(["text", waiting], dir)).toThrow("has no text (status: queued)");
    expect(() => run(["show", "99"], dir)).toThrow("no item 99");
    expect(() => run(["delete", "1"], dir)).toThrow("unknown command delete");
    expect(() => run(["list"], undefined)).toThrow("SPACE_APP_DATA_DIR");
    expect(() => run(["list"], join(dir, "elsewhere"))).toThrow("empty");
  });
});
