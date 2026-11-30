// Media without captions: get the audio, cut it into parts under the speech service's 25 MB limit
// and have ai-space transcribe each (POST /api/speech/transcribe, core docs/speech.md). yt-dlp and
// ffmpeg are optional host tools; without them only the cases that need them fail, each with its
// own message.
import { mkdirSync, readdirSync, rmSync, statSync } from "node:fs";
import { join, extname } from "node:path";
import { AppError } from "./errors.ts";
import type { Segment } from "./cli.ts";

export const SPEECH_LIMIT = 25 * 1024 * 1024;
export const PART_SECONDS = 600;
const MAX_DOWNLOAD = 1024 * 1024 * 1024;

export const AUDIO_EXT = ["mp3", "m4a", "wav", "flac", "aac", "ogg", "opus", "aiff", "wma"];
export const VIDEO_EXT = ["mp4", "mov", "m4v", "mkv", "webm", "mpeg", "mpg", "avi", "wmv", "flv"];

export function mediaKindOfName(name: string): "audio" | "video" | null {
  const ext = extname(name).slice(1).toLowerCase();
  if (AUDIO_EXT.includes(ext)) return "audio";
  if (VIDEO_EXT.includes(ext)) return "video";
  return null;
}

export type Tools = { ytDlp: string | null; ffmpeg: string | null; ffprobe: string | null };
export function findTools(path = process.env.PATH ?? ""): Tools {
  const w = (c: string) => Bun.which(c, { PATH: path }) ?? null;
  return { ytDlp: w("yt-dlp"), ffmpeg: w("ffmpeg"), ffprobe: w("ffprobe") };
}

async function run(cmd: string[], opts: { cwd?: string; env?: Record<string, string>; signal?: AbortSignal; timeoutMs?: number } = {}): Promise<{ code: number; out: string; err: string }> {
  const p = Bun.spawn(cmd, { cwd: opts.cwd, env: opts.env, stdout: "pipe", stderr: "pipe", stdin: "ignore" });
  const kill = () => { try { p.kill("SIGTERM"); } catch {} };
  const timer = setTimeout(kill, opts.timeoutMs ?? 30 * 60_000);
  opts.signal?.addEventListener("abort", kill, { once: true });
  const [out, err, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
  clearTimeout(timer);
  opts.signal?.removeEventListener("abort", kill);
  if (opts.signal?.aborted) throw new AppError("interrupted");
  return { code, out, err };
}

/** Seconds of a media file, or null when ffprobe is missing or cannot tell. */
export async function probeDuration(tools: Tools, file: string): Promise<number | null> {
  if (!tools.ffprobe) return null;
  const r = await run([tools.ffprobe, "-v", "error", "-show_entries", "format=duration", "-of", "default=nw=1:nk=1", file], { timeoutMs: 60_000 });
  const n = Number(r.out.trim());
  return r.code === 0 && Number.isFinite(n) && n > 0 ? n : null;
}

/** Downloads a direct media link (already checked by urlsafe) into `dir`. */
export async function downloadDirect(url: string, dir: string, check: (u: URL) => Promise<void>, signal?: AbortSignal): Promise<string> {
  mkdirSync(dir, { recursive: true });
  let res: Response | null = null;
  let current = new URL(url);
  // Redirects are followed by hand so that every hop passes the same address check.
  for (let hop = 0; hop < 6; hop++) {
    await check(current);
    try {
      res = await fetch(current, { signal, redirect: "manual", timeout: false } as RequestInit);
    } catch (e) {
      if (signal?.aborted) throw new AppError("interrupted");
      throw new AppError("media_download_failed", String((e as Error).message));
    }
    const location = res.headers.get("location");
    if (res.status >= 300 && res.status < 400 && location) {
      current = new URL(location, current);
      if (current.protocol !== "https:" && current.protocol !== "http:") throw new AppError("url_scheme");
      continue;
    }
    break;
  }
  if (!res || !res.ok || !res.body) throw new AppError("media_download_failed", `HTTP ${res?.status ?? "redirect loop"}`);
  const ext = (extname(new URL(url).pathname).slice(1).toLowerCase() || "bin").replace(/[^a-z0-9]/g, "").slice(0, 8);
  const file = join(dir, `source.${ext}`);
  const writer = Bun.file(file).writer();
  let size = 0;
  for await (const chunk of res.body as any as AsyncIterable<Uint8Array>) {
    size += chunk.byteLength;
    if (size > MAX_DOWNLOAD) { await writer.end(); rmSync(file, { force: true }); throw new AppError("media_too_large"); }
    writer.write(chunk);
  }
  await writer.end();
  return file;
}

/** Fetches the audio of a page (YouTube, a podcast host, …) with yt-dlp into `dir`. */
export async function downloadWithYtDlp(tools: Tools, url: string, dir: string, env: Record<string, string>, signal?: AbortSignal): Promise<{ file: string; title: string | null }> {
  if (!tools.ytDlp) throw new AppError("needs_ytdlp");
  mkdirSync(dir, { recursive: true });
  const args = [tools.ytDlp, "--no-playlist", "--no-progress", "--quiet", "--no-warnings", "-f", "bestaudio/best",
    "--max-filesize", "1G", "--print", "after_move:title", "-o", join(dir, "source.%(ext)s"), "--", url];
  const r = await run(args, { cwd: dir, env, signal, timeoutMs: 30 * 60_000 });
  const file = readdirSync(dir).find((f) => f.startsWith("source.") && !f.endsWith(".part"));
  if (r.code !== 0 || !file) throw new AppError("media_download_failed", r.err.trim().split("\n").slice(-2).join(" ").slice(0, 300));
  return { file: join(dir, file), title: r.out.trim().split("\n").pop()?.trim() || null };
}

export type Part = { file: string; offset: number };

/**
 * Cuts the audio into mono 16 kHz 64 kbit/s MP3 parts of PART_SECONDS (about 4.8 MB each). Without
 * ffmpeg a file already under the limit is sent whole; a larger one needs ffmpeg.
 */
export async function splitAudio(tools: Tools, source: string, dir: string, signal?: AbortSignal): Promise<Part[]> {
  if (!tools.ffmpeg) {
    if (statSync(source).size <= SPEECH_LIMIT && mediaKindOfName(source) === "audio") return [{ file: source, offset: 0 }];
    throw new AppError("needs_ffmpeg");
  }
  const out = join(dir, "parts");
  rmSync(out, { recursive: true, force: true });
  mkdirSync(out, { recursive: true });
  const r = await run([tools.ffmpeg, "-hide_banner", "-loglevel", "error", "-y", "-i", source, "-vn", "-ac", "1", "-ar", "16000",
    "-c:a", "libmp3lame", "-b:a", "64k", "-f", "segment", "-segment_time", String(PART_SECONDS), "-reset_timestamps", "1",
    join(out, "part%03d.mp3")], { signal, timeoutMs: 60 * 60_000 });
  const files = readdirSync(out).filter((f) => f.endsWith(".mp3")).sort();
  if (r.code !== 0 || !files.length) throw new AppError("media_download_failed", `ffmpeg: ${r.err.trim().slice(-300)}`);
  const parts: Part[] = [];
  let offset = 0;
  for (const f of files) {
    const file = join(out, f);
    parts.push({ file, offset });
    offset += (await probeDuration(tools, file)) ?? PART_SECONDS;
  }
  return parts;
}

/** Joins the parts' segments onto one timeline. */
export function joinSegments(parts: { offset: number; segments: Segment[]; text: string; duration?: number | null }[]): Segment[] {
  const all: Segment[] = [];
  for (const p of parts) {
    if (p.segments.length) {
      for (const s of p.segments) all.push({ start: round(s.start + p.offset), end: round(s.end + p.offset), text: s.text.trim() });
    } else if (p.text.trim()) {
      all.push({ start: round(p.offset), end: round(p.offset + (p.duration ?? 0)), text: p.text.trim() });
    }
  }
  return all.filter((s) => s.text);
}
const round = (n: number) => Math.round(n * 100) / 100;

export function clock(seconds: number): string {
  const s = Math.max(0, Math.floor(seconds));
  const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), r = s % 60;
  return h ? `${h}:${String(m).padStart(2, "0")}:${String(r).padStart(2, "0")}` : `${m}:${String(r).padStart(2, "0")}`;
}

/** The transcript as "[m:ss] text" lines, the shape the CLI prints for captions too. */
export function timedText(segments: Segment[]): string {
  return segments.map((s) => `[${clock(s.start)}] ${s.text}`).join("\n");
}

export type SpeechAnswer = { text: string; segments: Segment[]; provider: string | null; language: string | null };

/** One part to ai-space's speech service. 503 means no provider is set up on this Space. */
export async function transcribePart(file: string, language: string, signal?: AbortSignal): Promise<SpeechAnswer> {
  const base = process.env.SPACE_API_URL, token = process.env.SPACE_APP_TOKEN;
  if (!base || !token) throw new AppError("speech_unavailable", "SPACE_API_URL and SPACE_APP_TOKEN are missing");
  const form = new FormData();
  form.append("file", Bun.file(file), file.split("/").pop()!);
  if (language) form.append("language", language);
  form.append("tag", "transcribe");
  let res: Response;
  try {
    res = await fetch(new URL("/api/speech/transcribe", base), { method: "POST", headers: { authorization: `Bearer ${token}` }, body: form, signal, timeout: false } as RequestInit);
  } catch (e) {
    if (signal?.aborted) throw new AppError("interrupted");
    throw new AppError("speech_failed", String((e as Error).message));
  }
  const data = (await res.json().catch(() => ({}))) as any;
  if (res.status === 503) throw new AppError("speech_unavailable", String(data.error ?? ""));
  if (!res.ok || data.ok === false || typeof data.text !== "string") throw new AppError("speech_failed", `${res.status} ${String(data.error ?? "")}`.trim());
  const segments: Segment[] = Array.isArray(data.segments)
    ? data.segments.filter((s: any) => Number.isFinite(s?.start) && typeof s?.text === "string").map((s: any) => ({ start: s.start, end: Number.isFinite(s.end) ? s.end : s.start, text: s.text }))
    : [];
  return { text: data.text, segments, provider: typeof data.provider === "string" ? data.provider : null, language: data.language ?? null };
}
