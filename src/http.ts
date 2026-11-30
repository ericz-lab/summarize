// Input checks and the Markdown download, kept apart from server.ts so tests can reach them.
import { AppError } from "./errors.ts";
import type { Item, Options } from "./db.ts";

export const MAX_UPLOAD = 1024 * 1024 * 1024;
const LENGTHS = ["short", "medium", "long"] as const;
const LANGUAGES = ["zh", "en", "auto"] as const;

/** The form's options. `fallback` fills what a re-summarise leaves out. */
export function parseOptions(body: { length?: unknown; language?: unknown }, fallback: Options = { length: "medium", language: "en" }): Options {
  const length = body.length == null || body.length === "" ? fallback.length : String(body.length);
  const language = body.language == null || body.language === "" ? fallback.language : String(body.language);
  if (!(LENGTHS as readonly string[]).includes(length) || !(LANGUAGES as readonly string[]).includes(language)) throw new AppError("bad_options");
  return { length: length as Options["length"], language: language as Options["language"] };
}

/** A safe single path component for a stored upload, keeping the extension. */
export function sanitizeFileName(name: string): string {
  const base = name.split(/[\\/]/).pop() ?? "";
  let clean = base.normalize("NFC").replace(/[\u0000-\u001f\u007f<>:"|?*]/g, "_").replace(/^\.+/, "").trim();
  if (!clean) clean = "file";
  if (clean.length > 120) {
    const dot = clean.lastIndexOf(".");
    const ext = dot > 0 && clean.length - dot <= 10 ? clean.slice(dot) : "";
    clean = clean.slice(0, 120 - ext.length) + ext;
  }
  return clean;
}

/** Summary, source link and full text in one Markdown file. */
export function markdownExport(item: Item): { name: string; text: string } {
  const title = item.title || item.file_name || item.source_url || `Item ${item.id}`;
  const lines = [`# ${title}`, ""];
  if (item.source_url) lines.push(`Source: <${item.source_url}>`, "");
  else if (item.file_name) lines.push(`Source: ${item.file_name}`, "");
  lines.push("## Summary", "", item.summary?.trim() || "_No summary yet._", "", "## Full text", "", item.extracted?.trim() || "_No text extracted._", "");
  const stem = title.replace(/[\\/:*?"<>|\u0000-\u001f]/g, " ").replace(/\s+/g, " ").trim().slice(0, 80) || "summary";
  return { name: `${stem}.md`, text: lines.join("\n") };
}
