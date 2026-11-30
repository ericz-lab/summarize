// Processing: a small queue in the server (two items at a time) that survives the tab closing. The
// page follows it over SSE (events). Each item: extract (the CLI, or the file itself), transcribe
// media without captions through ai-space, then summarise through ai-space.
import { join } from "node:path";
import { mkdirSync, rmSync, existsSync } from "node:fs";
import { AppError, codeOf } from "./errors.ts";
import { findRunner, runExtract, toolEnv, countWords, type ToolDirs, type Extraction, type Segment } from "./cli.ts";
import { findTools, downloadDirect, downloadWithYtDlp, splitAudio, transcribePart, joinSegments, timedText, probeDuration, type Tools } from "./media.ts";
import { fileKind, kindOfLink, isYouTube, isMediaKind, directMediaKind, isPodcastHost } from "./kinds.ts";
import { checkLinkTarget, parseLink } from "./urlsafe.ts";
import { summarise, type AskFn } from "./summary.ts";
import type { Store, Item, ListRow, Progress, Step, RunInfo, Kind } from "./db.ts";

export const CONCURRENCY = 2;
/** Every run ends within this time of the request that queued it, so the Space's idle stop (launch.idleTimeoutMs, 2 h) never cuts one. */
export const RUN_DEADLINE_MS = 110 * 60_000;

export type Event = { type: "item"; item: ListRow } | { type: "deleted"; id: number };

export function listRow(i: Item): ListRow {
  return { id: i.id, title: i.title, source_url: i.source_url, file_name: i.file_name, kind: i.kind, status: i.status, created_at: i.created_at, updated_at: i.updated_at, error_code: i.error_code, progress: i.progress };
}

export type PipelineDeps = {
  store: Store;
  dataDir: string;
  dirs: ToolDirs;
  ask: AskFn;
  allowPrivate: () => boolean;
};

type Job = { id: number; mode: "full" | "summary" };

export class Pipeline {
  private queue: Job[] = [];
  private running = new Map<number, AbortController>();
  private listeners = new Set<(e: Event) => void>();
  constructor(private deps: PipelineDeps) {}

  subscribe(fn: (e: Event) => void): () => void {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }
  emit(e: Event) { for (const fn of this.listeners) try { fn(e); } catch {} }

  uploadDir(id: number) { return join(this.deps.dataDir, "uploads", String(id)); }
  workDir(id: number) { return join(this.deps.dataDir, "work", String(id)); }

  isActive(id: number) { return this.running.has(id) || this.queue.some((j) => j.id === id); }

  enqueue(id: number, mode: Job["mode"]) {
    this.queue.push({ id, mode });
    this.pump();
  }

  cancel(id: number) {
    this.queue = this.queue.filter((j) => j.id !== id);
    this.running.get(id)?.abort();
  }

  /** On SIGTERM: stop the children; the items are marked interrupted at the next start. */
  stopAll() { for (const c of this.running.values()) c.abort(); }

  private set(id: number, patch: Partial<Item>) {
    const item = this.deps.store.update(id, patch);
    if (item) this.emit({ type: "item", item: listRow(item) });
    return item;
  }
  private progress(id: number, progress: Progress, status?: Item["status"]) {
    this.set(id, status ? { progress, status } : { progress });
  }

  private pump() {
    while (this.running.size < CONCURRENCY && this.queue.length) {
      const job = this.queue.shift()!;
      const ctl = new AbortController();
      this.running.set(job.id, ctl);
      this.process(job, ctl).finally(() => {
        this.running.delete(job.id);
        this.pump();
      });
    }
  }

  private async process(job: Job, ctl: AbortController) {
    const { store } = this.deps;
    const item = store.get(job.id);
    if (!item) return;
    const deadline = (item.deadline_at ?? Date.now() + RUN_DEADLINE_MS) - Date.now();
    let timedOut = false;
    const timer = setTimeout(() => { timedOut = true; ctl.abort(); }, Math.max(1000, deadline));
    const run: RunInfo = job.mode === "summary" ? { ...item.run, steps: item.run.steps.filter((s) => s.step !== "summarise") } : { steps: [] };
    try {
      let current = item;
      if (job.mode === "full" || !item.extracted) current = await this.extract(item, run, ctl.signal);
      await this.summarise(current, run, ctl.signal);
      this.set(item.id, { status: "done", progress: null, error_code: null, error_detail: null, run });
    } catch (e) {
      const { code, detail } = timedOut ? { code: "timeout", detail: "" } : codeOf(e);
      if (code === "internal") console.error(`[summarize] item ${item.id}:`, e);
      if (store.get(item.id)) this.set(item.id, { status: "failed", progress: null, error_code: code, error_detail: detail || null, run });
    } finally {
      clearTimeout(timer);
      rmSync(this.workDir(item.id), { recursive: true, force: true });
    }
  }

  // ---- extraction ----------------------------------------------------------------------------

  private async extract(item: Item, run: RunInfo, signal: AbortSignal): Promise<Item> {
    this.progress(item.id, { step: "extracting" }, "extracting");
    if (item.file_name) return this.extractFile(item, run, signal);
    return this.extractLink(item, run, signal);
  }

  private async runner() {
    const r = await findRunner(this.deps.dirs);
    if (r.kind === "missing") throw new AppError("cli_missing", r.node ? `node ${r.node}` : "");
    return r;
  }

  private async extractFile(item: Item, run: RunInfo, signal: AbortSignal): Promise<Item> {
    const file = join(this.uploadDir(item.id), item.file_name!);
    if (!existsSync(file)) throw new AppError("not_found", "the uploaded file is gone");
    const kind = fileKind(item.file_name!)!;
    const started = performance.now();
    if (kind === "file") {
      const text = (await Bun.file(file).text()).replace(/\r\n/g, "\n").trim();
      if (!text) throw new AppError("extract_empty");
      run.extractor = "direct";
      run.steps.push({ step: "extract", ms: Math.round(performance.now() - started) });
      return this.set(item.id, { kind, extracted: text, segments: null, word_count: countWords(text), title: item.title ?? firstHeading(text) ?? item.file_name, run })!;
    }
    if (kind === "pdf") {
      const runner = await this.runner();
      const { extraction, record } = await runExtract(runner, this.deps.dirs, file, false, signal);
      Object.assign(run, { extractor: record.runner, argv: record.argv, envNames: record.envNames, toolKeysSeen: extraction.keysSeen });
      run.steps.push({ step: "extract", ms: record.ms });
      return this.saveExtraction(item, "pdf", extraction, run, extraction.title === item.file_name ? firstHeading(extraction.content) ?? item.file_name : extraction.title);
    }
    // audio / video: ai-space transcribes it.
    run.extractor = "speech";
    return this.transcribe(item, kind, file, run, signal, item.title ?? item.file_name);
  }

  private async extractLink(item: Item, run: RunInfo, signal: AbortSignal): Promise<Item> {
    const url = parseLink(item.source_url!);
    const check = (u: URL) => checkLinkTarget(u, this.deps.allowPrivate());
    await check(url);
    const direct = directMediaKind(url);
    if (direct) {
      // A direct media link: no page to read; download it (every redirect checked) and transcribe.
      run.extractor = "speech";
      const started = performance.now();
      this.progress(item.id, { step: "downloading" });
      const file = await downloadDirect(url.toString(), this.workDir(item.id), check, signal);
      run.steps.push({ step: "download", ms: Math.round(performance.now() - started) });
      return this.transcribe(item, direct, file, run, signal, decodeURIComponent(url.pathname.split("/").pop() || url.hostname));
    }
    const runner = await this.runner();
    let extraction: Extraction | null = null;
    try {
      const r = await runExtract(runner, this.deps.dirs, url.toString(), true, signal);
      extraction = r.extraction;
      Object.assign(run, { extractor: r.record.runner, argv: r.record.argv, envNames: r.record.envNames, transcriptSource: extraction.transcriptSource, notes: extraction.notes, toolKeysSeen: extraction.keysSeen });
      run.steps.push({ step: "extract", ms: r.record.ms });
    } catch (e) {
      const rec = (e as any)?.record;
      if (rec) Object.assign(run, { extractor: rec.runner, argv: rec.argv, envNames: rec.envNames }), run.steps.push({ step: "extract", ms: rec.ms, note: "failed" });
      // The CLI found media it would need its own transcription for: ai-space does that instead.
      if (!(e instanceof AppError && e.code === "cli_failed" && e.detail === "needs_transcription")) throw e;
    }
    const kind: Kind = extraction ? kindOfLink(url, extraction) : isYouTube(url) ? "youtube" : isPodcastHost(url) ? "podcast" : "video";
    if (extraction && (!isMediaKind(kind) || extraction.hasTranscript)) return this.saveExtraction(item, kind, extraction, run, extraction.title);
    // Media without captions: the audio through yt-dlp, the words through ai-space.
    const tools = findTools(process.env.PATH);
    const started = performance.now();
    this.progress(item.id, { step: "downloading" });
    const got = await downloadWithYtDlp(tools, url.toString(), this.workDir(item.id), toolEnv(this.deps.dirs), signal);
    run.steps.push({ step: "download", ms: Math.round(performance.now() - started), note: "yt-dlp" });
    return this.transcribe(item, kind, got.file, run, signal, extraction?.title ?? got.title ?? url.hostname, extraction?.site ?? null);
  }

  private saveExtraction(item: Item, kind: Kind, x: Extraction, run: RunInfo, title: string | null): Item {
    return this.set(item.id, {
      kind, title: title ?? item.title, site: x.site, extracted: x.content, segments: x.segments,
      duration: x.duration, word_count: x.wordCount, run,
    })!;
  }

  // ---- transcription through ai-space ---------------------------------------------------------

  private async transcribe(item: Item, kind: Kind, file: string, run: RunInfo, signal: AbortSignal, title: string | null, site: string | null = null): Promise<Item> {
    const tools = findTools(process.env.PATH);
    const work = this.workDir(item.id);
    mkdirSync(work, { recursive: true });
    const duration = await probeDuration(tools, file);
    const parts = await splitAudio(tools, file, work, signal);
    const started = performance.now();
    const answers: { offset: number; segments: Segment[]; text: string; duration?: number | null }[] = [];
    for (let i = 0; i < parts.length; i++) {
      this.progress(item.id, { step: "transcribing", part: i + 1, parts: parts.length }, "transcribing");
      const a = await transcribePart(parts[i].file, "", signal);
      run.speechProvider = a.provider;
      const next = parts[i + 1]?.offset ?? duration;
      answers.push({ offset: parts[i].offset, segments: a.segments, text: a.text, duration: next != null ? next - parts[i].offset : null });
    }
    run.steps.push({ step: "transcribe", ms: Math.round(performance.now() - started), parts: parts.length });
    const segments = joinSegments(answers);
    const text = segments.length ? timedText(segments) : answers.map((a) => a.text).join("\n\n").trim();
    if (!text) throw new AppError("extract_empty");
    run.transcriptSource = "ai-space speech";
    return this.set(item.id, { kind, title: item.title ?? title, site, extracted: text, segments: segments.length ? segments : null, duration, word_count: countWords(text), run })!;
  }

  // ---- summary through ai-space ---------------------------------------------------------------

  private async summarise(item: Item, run: RunInfo, signal: AbortSignal) {
    if (signal.aborted) throw new AppError("interrupted");
    this.progress(item.id, { step: "summarising" }, "summarising");
    const started = performance.now();
    const timed = !!item.segments?.length || /^\[(\d{1,2}:)?\d{1,2}:\d{2}\]/m.test(item.extracted ?? "");
    let result: { markdown: string; parts: number };
    try {
      result = await summarise({
        title: item.title, source: item.source_url ?? item.file_name ?? "", kind: item.kind ?? "web",
        text: item.extracted ?? "", timed: timed && isMediaKind(item.kind), options: item.options,
      }, this.deps.ask, (part, parts) => { if (parts > 1) this.progress(item.id, { step: "summarising", part, parts }); });
    } catch (e) {
      if (signal.aborted) throw new AppError("interrupted");
      throw e instanceof AppError ? e : new AppError("model_failed", String((e as Error).message ?? e).slice(0, 300));
    }
    if (signal.aborted) throw new AppError("interrupted");
    run.summaryParts = result.parts;
    run.steps.push({ step: "summarise", ms: Math.round(performance.now() - started), parts: result.parts });
    this.set(item.id, { summary: result.markdown, run });
  }
}

function firstHeading(text: string): string | null {
  const m = text.match(/^#{1,3}\s+(.+)$/m) ?? text.match(/^(.{3,120})$/m);
  return m ? m[1].trim().slice(0, 160) : null;
}
