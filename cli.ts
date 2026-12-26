#!/usr/bin/env bun
// The library from a terminal or an agent (agents/reader.md). It reads the app's database directly and writes
// nothing, so it works while the app is stopped and in a read-only sandbox. (src/cli.ts is another thing: it
// runs the upstream extraction tool.)
import { existsSync } from "node:fs";
import { join } from "node:path";
import { Store, type Item, type ListRow } from "./src/db.ts";

const USAGE = `usage: bun cli.ts <command>

  list [--q words] [--limit n]    the library, newest first (30 by default); --q looks in titles, links, texts and summaries
  show <id>                       one item: its source, its state, its summary, the length of its text
  text <id> [--from n]            its full text or transcript, 25,000 characters at a time
  text <id> --find words          the passages of the text that hold these words, with their positions`;

/** What one call prints: an agent's shell cuts longer output. */
const PAGE = 25_000;
const AROUND = 300;
const MAX_FOUND = 20;

class CliError extends Error {}

const FLAGS = ["q", "limit", "from", "find"] as const;
type Flags = Partial<Record<(typeof FLAGS)[number], string>>;

function parse(argv: string[]): { words: string[]; flags: Flags } {
  const words: string[] = [], flags: Flags = {};
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (!arg.startsWith("--")) { words.push(arg); continue; }
    const name = FLAGS.find((f) => arg === `--${f}`);
    if (!name) throw new CliError(`unknown option ${arg}\n\n${USAGE}`);
    const value = argv[++i];
    if (!value) throw new CliError(`${arg} needs a value`);
    flags[name] = value;
  }
  return { words, flags };
}

function whole(value: string | undefined, fallback: number, name: string): number {
  const n = value === undefined ? fallback : Number(value);
  if (!Number.isInteger(n) || n < 0) throw new CliError(`${name} is a whole number`);
  return n;
}

const nameOf = (i: Pick<Item, "id" | "title" | "file_name" | "source_url">) => (i.title || i.file_name || i.source_url || `Item ${i.id}`).replace(/\s+/g, " ");
const day = (ms: number) => new Date(ms).toISOString().slice(0, 10);

function list(rows: ListRow[], limit: number): string {
  const head = `items: ${rows.length > limit ? `${limit} of ${rows.length}` : rows.length}`;
  return [head, ...rows.slice(0, limit).map((i) => [i.id, i.kind ?? "web", i.status, day(i.created_at), nameOf(i), i.source_url ?? i.file_name ?? ""].join(" | "))].join("\n");
}

function show(i: Item): string {
  const text = i.extracted ?? "";
  const lines = [
    `# ${nameOf(i)}`, "",
    `- id: ${i.id}`,
    `- source: ${i.source_url ?? i.file_name ?? ""}`,
    `- kind: ${i.kind ?? "web"}${i.site ? `, ${i.site}` : ""}`,
    ...(i.duration ? [`- duration: ${Math.round(i.duration)} seconds`] : []),
    `- added: ${day(i.created_at)}`,
    `- status: ${i.status}${i.error_code ? ` (${i.error_code}${i.error_detail ? `: ${i.error_detail}` : ""})` : ""}`,
    text ? `- text: ${text.length} characters, read it with: bun cli.ts text ${i.id}` : "- text: none extracted",
    "", "## Summary", "", i.summary?.trim() || "(none yet)",
  ];
  return lines.join("\n");
}

function page(i: Item, from: number): string {
  const text = i.extracted ?? "", end = Math.min(text.length, from + PAGE);
  const next = end < text.length ? `; the rest: bun cli.ts text ${i.id} --from ${end}` : "; this is the end";
  return `${text.slice(from, end)}\n\n[characters ${Math.min(from, end)}-${end} of ${text.length}${next}]`;
}

function find(i: Item, words: string): string {
  const text = i.extracted ?? "", pattern = new RegExp(words.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "gi");
  const passages: { from: number; to: number }[] = [];
  let count = 0;
  for (const m of text.matchAll(pattern)) {
    count++;
    const from = Math.max(0, m.index - AROUND), to = Math.min(text.length, m.index + m[0].length + AROUND), last = passages.at(-1);
    if (last && from <= last.to) last.to = to;
    else passages.push({ from, to });
  }
  if (!count) return `"${words}" is not in the text of ${i.id}`;
  const more = passages.length > MAX_FOUND ? `, the first ${MAX_FOUND} passages` : "";
  return [`"${words}": ${count} times${more}`, ...passages.slice(0, MAX_FOUND).map((p) => `[characters ${p.from}-${p.to}]\n${text.slice(p.from, p.to)}`)].join("\n\n");
}

/** Runs one command on a data directory and answers what it prints. */
export function run(argv: string[], dataDir: string | undefined): string {
  const [command = "help"] = argv;
  if (command === "help" || argv.includes("--help")) return USAGE;
  const { words, flags } = parse(argv);
  if (!["list", "show", "text"].includes(command)) throw new CliError(`unknown command ${command}\n\n${USAGE}`);
  if (!dataDir) throw new CliError("SPACE_APP_DATA_DIR is not set: run this inside ai-space, or name the app's data directory in it");
  const path = join(dataDir, "summarize.db");
  if (!existsSync(path)) throw new CliError("the library is empty: the app has not been opened yet");
  const store = new Store(path, { readonly: true });
  try {
    if (command === "list") return list(store.list(-1, flags.q ?? words.slice(1).join(" ")), whole(flags.limit, 30, "--limit"));
    const id = Number(words[1]);
    if (!Number.isInteger(id) || id <= 0) throw new CliError(`${command} needs an item's number\n\n${USAGE}`);
    const item = store.get(id);
    if (!item) throw new CliError(`no item ${id}`);
    if (command === "show") return show(item);
    if (!item.extracted) throw new CliError(`item ${id} has no text (status: ${item.status})`);
    return flags.find ? find(item, flags.find) : page(item, whole(flags.from, 0, "--from"));
  } finally {
    store.db.close();
  }
}

if (import.meta.main) {
  try {
    console.log(run(process.argv.slice(2), process.env.SPACE_APP_DATA_DIR));
  } catch (err) {
    console.error((err as Error).message);
    process.exit(1);
  }
}
