// The library: one SQLite file in the app's data directory.
import { Database } from "bun:sqlite";
import type { Segment } from "./cli.ts";

export const KINDS = ["web", "youtube", "podcast", "pdf", "file", "audio", "video"] as const;
export type Kind = (typeof KINDS)[number];
export const ACTIVE = ["queued", "extracting", "transcribing", "summarising"] as const;
export type Status = (typeof ACTIVE)[number] | "done" | "failed";

export type Options = { length: "short" | "medium" | "long"; language: "zh" | "en" | "auto" };
export type Step = { step: "extract" | "download" | "transcribe" | "summarise"; ms: number; parts?: number; note?: string };
export type RunInfo = {
  extractor?: string;          // which CLI runner, "direct" for a text file, "speech" for media
  argv?: string[];             // the command line the CLI ran with
  envNames?: string[];         // the names (never values) of its environment
  steps: Step[];
  summaryParts?: number;       // >1: summarised in parts, then merged
  speechProvider?: string | null;
  transcriptSource?: string | null;
  notes?: string[];
  toolKeysSeen?: string[];     // the CLI's own report of the provider keys it saw (always [])
};
export type Progress = { step: "extracting" | "downloading" | "transcribing" | "summarising"; part?: number; parts?: number } | null;

export type Item = {
  id: number;
  source_url: string | null;
  file_name: string | null;
  kind: Kind | null;
  title: string | null;
  site: string | null;
  duration: number | null;
  word_count: number | null;
  status: Status;
  error_code: string | null;
  error_detail: string | null;
  extracted: string | null;
  segments: Segment[] | null;
  summary: string | null;
  options: Options;
  run: RunInfo;
  progress: Progress;
  created_at: number;
  updated_at: number;
  deadline_at: number | null;
};

export type ListRow = Pick<Item, "id" | "title" | "source_url" | "file_name" | "kind" | "status" | "created_at" | "updated_at" | "error_code" | "progress">;

const JSON_COLS = ["segments", "options", "run", "progress"] as const;

export class Store {
  db: Database;
  constructor(path: string) {
    this.db = new Database(path, { create: true });
    this.db.exec("PRAGMA journal_mode = WAL; PRAGMA busy_timeout = 5000;");
    this.db.exec(`CREATE TABLE IF NOT EXISTS items (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      source_url TEXT, file_name TEXT, kind TEXT, title TEXT, site TEXT,
      duration REAL, word_count INTEGER,
      status TEXT NOT NULL, error_code TEXT, error_detail TEXT,
      extracted TEXT, segments TEXT, summary TEXT,
      options TEXT NOT NULL, run TEXT NOT NULL DEFAULT '{"steps":[]}', progress TEXT,
      created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, deadline_at INTEGER
    )`);
    this.db.exec(`CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT NOT NULL)`);
  }

  private decode(row: any): Item {
    if (!row) return row;
    for (const c of JSON_COLS) row[c] = row[c] ? JSON.parse(row[c]) : c === "run" ? { steps: [] } : null;
    return row as Item;
  }

  create(fields: { source_url?: string | null; file_name?: string | null; kind?: Kind | null; title?: string | null; options: Options; deadline_at: number }): Item {
    const now = Date.now();
    const row = this.db.query(`INSERT INTO items (source_url, file_name, kind, title, status, options, run, created_at, updated_at, deadline_at)
      VALUES (?, ?, ?, ?, 'queued', ?, '{"steps":[]}', ?, ?, ?) RETURNING *`).get(
      fields.source_url ?? null, fields.file_name ?? null, fields.kind ?? null, fields.title ?? null, JSON.stringify(fields.options), now, now, fields.deadline_at);
    return this.decode(row);
  }

  get(id: number): Item | null {
    return this.decode(this.db.query("SELECT * FROM items WHERE id = ?").get(id)) ?? null;
  }

  list(limit = 500): ListRow[] {
    return (this.db.query(`SELECT id, title, source_url, file_name, kind, status, created_at, updated_at, error_code, progress
      FROM items ORDER BY created_at DESC, id DESC LIMIT ?`).all(limit) as any[]).map((r) => ({ ...r, progress: r.progress ? JSON.parse(r.progress) : null }));
  }

  update(id: number, patch: Partial<Omit<Item, "id" | "created_at">>): Item | null {
    const keys = Object.keys(patch).filter((k) => k !== "id" && k !== "created_at");
    if (!keys.length) return this.get(id);
    const values = keys.map((k) => {
      const v = (patch as any)[k];
      return (JSON_COLS as readonly string[]).includes(k) ? (v == null ? null : JSON.stringify(v)) : v;
    });
    this.db.query(`UPDATE items SET ${keys.map((k) => `${k} = ?`).join(", ")}, updated_at = ? WHERE id = ?`).run(...values, Date.now(), id);
    return this.get(id);
  }

  delete(id: number): boolean {
    return this.db.query("DELETE FROM items WHERE id = ?").run(id).changes > 0;
  }

  /** At start: whatever was running when the process stopped cannot carry on; the person retries it. */
  markInterrupted(): number {
    const r = this.db.query(`UPDATE items SET status = 'failed', error_code = 'interrupted', error_detail = NULL, progress = NULL, updated_at = ?
      WHERE status IN (${ACTIVE.map(() => "?").join(",")})`).run(Date.now(), ...ACTIVE);
    return r.changes;
  }

  setting(key: string): string | null {
    return (this.db.query("SELECT value FROM settings WHERE key = ?").get(key) as { value: string } | null)?.value ?? null;
  }
  setSetting(key: string, value: string) {
    this.db.query("INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").run(key, value);
  }
}
