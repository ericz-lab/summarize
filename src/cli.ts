// The upstream `summarize` CLI (github.com/steipete/summarize, MIT), used for extraction only.
//
// Its own summarising and its own transcription reach AI outside ai-space, so they must never run.
// What guarantees that (read from the upstream docs and code at commit d8c49b4):
// - `--extract`: no summary call at all (docs/extract-only.md).
// - The environment is built from an allowlist (toolEnv): no API key, provider base URL, model,
//   CLI-provider path or transcriber command of the person's or the Space's reaches the tool. With
//   no key, Groq/AssemblyAI/Gemini/OpenAI/FAL/Deepgram/ElevenLabs/Apify/Firecrawl cannot run, and
//   markitdown's PDF OCR fallback (only with OPENAI_API_KEY) cannot either.
// - SUMMARIZE_DISABLE_LOCAL_WHISPER_CPP=1 turns off local whisper.cpp; the ONNX transcribers need
//   SUMMARIZE_ONNX_*_CMD, which are never passed.
// - HOME (and XDG_*) point at an empty directory under the app's data, so ~/.summarize/config.json
//   (which can carry `env` keys, a model, slides or a transcriber) is never read; the working
//   directory is an empty one too, because the CLI merges `./.env` into its environment.
// - `--firecrawl off`; URLs get `--markdown-mode readability` (in extract mode that converts with
//   local markitdown only, never an LLM); `--youtube web` takes published captions only, never the
//   yt-dlp + transcription path. Media without captions is transcribed by ai-space (media.ts).
// - Local audio/video files are never given to the CLI; text files are read directly.
import { mkdirSync, rmSync, existsSync } from "node:fs";
import { join } from "node:path";
import { AppError } from "./errors.ts";

/** The npm version the app runs when no `summarize` binary is on PATH (released 2026-11-16). */
export const PINNED_VERSION = "0.26.1";
export const PACKAGE = "@steipete/summarize";
export const MAX_EXTRACT_CHARS = 1_000_000;
const RUN_TIMEOUT_MS = 10 * 60_000;

export type Runner = { kind: "path" | "npx"; command: string[]; version?: string; label: string };
export type RunnerProblem = { kind: "missing"; node?: string };

function which(cmd: string, path = process.env.PATH ?? ""): string | null {
  return Bun.which(cmd, { PATH: path }) ?? null;
}

async function output(cmd: string[], env: Record<string, string>, timeoutMs = 20_000): Promise<{ code: number; out: string }> {
  try {
    const p = Bun.spawn(cmd, { env, stdout: "pipe", stderr: "pipe", stdin: "ignore" });
    const timer = setTimeout(() => p.kill(), timeoutMs);
    const out = await new Response(p.stdout).text();
    const code = await p.exited;
    clearTimeout(timer);
    return { code, out: out.trim() };
  } catch {
    return { code: -1, out: "" };
  }
}

export function nodeMajor(version: string): number {
  const m = version.trim().match(/^v?(\d+)\./);
  return m ? Number(m[1]) : 0;
}

let cached: { at: number; value: Runner | RunnerProblem } | null = null;

/**
 * How the CLI is reached: a `summarize` binary on PATH that answers a version, else npx with the
 * pinned version when Node 24 or later is there, else nothing (the person is told what to install).
 */
export async function findRunner(dirs: ToolDirs, force = false): Promise<Runner | RunnerProblem> {
  if (!force && cached && Date.now() - cached.at < 60_000) return cached.value;
  const env = toolEnv(dirs);
  let value: Runner | RunnerProblem;
  const bin = which("summarize", env.PATH);
  const own = bin ? await output([bin, "--version"], env) : null;
  if (bin && own && own.code === 0 && /^\d+\.\d+\.\d+/.test(own.out)) {
    value = { kind: "path", command: [bin], version: own.out.split(/\s/)[0], label: `summarize ${own.out.split(/\s/)[0]} (PATH)` };
  } else {
    const node = which("node", env.PATH);
    const npx = which("npx", env.PATH);
    const nv = node ? (await output([node, "--version"], env)).out : "";
    if (node && npx && nodeMajor(nv) >= 24) {
      value = { kind: "npx", command: [npx, "-y", `${PACKAGE}@${PINNED_VERSION}`], version: PINNED_VERSION, label: `npx ${PACKAGE}@${PINNED_VERSION} (node ${nv})` };
    } else {
      value = { kind: "missing", node: nv || undefined };
    }
  }
  cached = { at: Date.now(), value };
  return value;
}

export type ToolDirs = { home: string; work: string; tmp: string };

export function toolDirs(dataDir: string): ToolDirs {
  const root = join(dataDir, "tool");
  const dirs = { home: join(root, "home"), work: join(root, "work"), tmp: join(root, "tmp") };
  for (const d of Object.values(dirs)) mkdirSync(d, { recursive: true });
  return dirs;
}

/** Variables passed through from the app's own environment: never a key or a provider setting. */
const PASS_THROUGH = ["PATH", "LANG", "LC_ALL", "HTTPS_PROXY", "HTTP_PROXY", "NO_PROXY", "https_proxy", "http_proxy", "no_proxy", "SSL_CERT_FILE"];

/** The whole environment the CLI gets. An allowlist: anything not named here is absent. */
export function toolEnv(dirs: ToolDirs, source: Record<string, string | undefined> = process.env): Record<string, string> {
  const env: Record<string, string> = {};
  for (const k of PASS_THROUGH) if (source[k]) env[k] = source[k]!;
  env.PATH ||= "/usr/local/bin:/opt/homebrew/bin:/usr/bin:/bin";
  Object.assign(env, {
    HOME: dirs.home,
    USERPROFILE: dirs.home,
    XDG_CONFIG_HOME: join(dirs.home, ".config"),
    XDG_CACHE_HOME: join(dirs.home, ".cache"),
    XDG_DATA_HOME: join(dirs.home, ".local", "share"),
    TMPDIR: dirs.tmp,
    NO_COLOR: "1",
    SUMMARIZE_LOCALE: "en",
    SUMMARIZE_DISABLE_LOCAL_WHISPER_CPP: "1",
    npm_config_cache: join(dirs.home, ".npm"),
    npm_config_update_notifier: "false",
    npm_config_fund: "false",
    npm_config_audit: "false",
  });
  return env;
}

/** The CLI's flags for one input. `isUrl` false means a local PDF file. */
export function extractArgs(input: string, isUrl: boolean): string[] {
  const args = [input, "--extract", "--json", "--format", "md", "--firecrawl", "off", "--timestamps",
    "--timeout", "2m", "--max-extract-characters", String(MAX_EXTRACT_CHARS), "--metrics", "off",
    "--no-cache", "--plain"];
  // --markdown-mode is refused for local files unless it is `llm`; for files it is left unset
  // (a local PDF goes through markitdown, never an LLM, in extract mode).
  if (isUrl) args.push("--markdown-mode", "readability", "--youtube", "web", "--embedded-video", "auto");
  return args;
}

export type Segment = { start: number; end: number; text: string };
export type Extraction = {
  title: string | null;
  site: string | null;
  content: string;
  wordCount: number;
  duration: number | null;
  segments: Segment[] | null;
  transcriptSource: string | null;
  transcriptProvider: string | null;
  mediaType: string | null;
  isVideoOnly: boolean;
  hasTranscript: boolean;
  notes: string[];
  /** The CLI's own report (`env`) of which provider keys it saw: must always be empty. */
  keysSeen: string[];
};

export function countWords(text: string): number {
  const cjk = (text.match(/[぀-ヿ㐀-鿿豈-﫿]/g) ?? []).length;
  const latin = text.replace(/[぀-ヿ㐀-鿿豈-﫿]/g, " ").split(/\s+/).filter(Boolean).length;
  return cjk + latin;
}

/** Reads the CLI's `--extract --json` envelope (`extracted`). Throws AppError("extract_empty"). */
export function parseExtraction(stdout: string): Extraction {
  let doc: any;
  try { doc = JSON.parse(stdout); } catch { throw new AppError("cli_failed", "the tool did not answer JSON"); }
  const e = doc?.extracted;
  if (!e || typeof e !== "object") throw new AppError("cli_failed", "no extracted content");
  const content = typeof e.content === "string" ? e.content.trim() : "";
  const raw: any[] = Array.isArray(e.transcriptSegments) ? e.transcriptSegments : Array.isArray(e.transcriptMetadata?.segments) ? e.transcriptMetadata.segments : [];
  const segments = raw
    .filter((s) => s && typeof s.text === "string" && Number.isFinite(s.startMs))
    .map((s) => ({ start: s.startMs / 1000, end: Number.isFinite(s.endMs) ? s.endMs / 1000 : s.startMs / 1000, text: s.text.trim() }));
  const source = typeof e.transcriptSource === "string" ? e.transcriptSource : null;
  const hasTranscript = Boolean(source && !["unavailable", "unknown", "html"].includes(source)) || segments.length > 0;
  const notes = [e.diagnostics?.markdown?.notes, e.diagnostics?.transcript?.notes].filter((n): n is string => typeof n === "string" && !!n);
  if (!content) throw new AppError("extract_empty");
  const duration = Number.isFinite(e.mediaDurationSeconds) ? e.mediaDurationSeconds : Number.isFinite(e.transcriptMetadata?.durationSeconds) ? e.transcriptMetadata.durationSeconds : null;
  return {
    title: typeof e.title === "string" && e.title.trim() ? e.title.trim() : typeof e.filename === "string" ? e.filename : null,
    site: typeof e.siteName === "string" ? e.siteName : null,
    content,
    wordCount: Number.isFinite(e.wordCount) ? e.wordCount : countWords(content),
    duration,
    segments: segments.length ? segments : null,
    transcriptSource: source,
    transcriptProvider: typeof e.transcriptionProvider === "string" ? e.transcriptionProvider : null,
    mediaType: typeof e.mediaType === "string" ? e.mediaType : null,
    isVideoOnly: e.isVideoOnly === true,
    hasTranscript,
    notes,
    keysSeen: Object.entries(doc.env ?? {}).filter(([, v]) => v === true).map(([k]) => k),
  };
}

/** Maps the CLI's stderr (English: SUMMARIZE_LOCALE=en) onto the app's codes. */
export function classifyFailure(stderr: string): AppError {
  const s = stderr.toLowerCase();
  if (s.includes("media file transcription requires") || s.includes("transcription requires")) return new AppError("cli_failed", "needs_transcription");
  if (s.includes("markitdown") || s.includes("uvx") || s.includes("preprocess")) return new AppError("pdf_needs_uv");
  if (s.includes("timed out") || s.includes("timeout")) return new AppError("cli_timeout");
  const line = stderr.trim().split("\n").filter(Boolean).slice(-3).join(" ").slice(0, 400);
  return new AppError("cli_failed", line);
}

export type RunRecord = { runner: string; argv: string[]; envNames: string[]; ms: number; exit: number };

/** Runs one extraction. `signal` stops it (the process is killed). */
export async function runExtract(runner: Runner, dirs: ToolDirs, input: string, isUrl: boolean, signal?: AbortSignal): Promise<{ extraction: Extraction; record: RunRecord }> {
  const env = toolEnv(dirs);
  // The CLI merges ./.env into its environment: the working directory must never hold one.
  if (existsSync(join(dirs.work, ".env"))) rmSync(join(dirs.work, ".env"), { force: true });
  const argv = [...runner.command, ...extractArgs(input, isUrl)];
  const started = performance.now();
  const p = Bun.spawn(argv, { cwd: dirs.work, env, stdout: "pipe", stderr: "pipe", stdin: "ignore" });
  const kill = () => { try { p.kill("SIGTERM"); } catch {} };
  const timer = setTimeout(kill, RUN_TIMEOUT_MS);
  signal?.addEventListener("abort", kill, { once: true });
  const [stdout, stderr, exit] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
  clearTimeout(timer);
  signal?.removeEventListener("abort", kill);
  const record: RunRecord = { runner: runner.label, argv, envNames: Object.keys(env).sort(), ms: Math.round(performance.now() - started), exit };
  console.log(`[summarize] ran: ${JSON.stringify(argv)} env names: ${record.envNames.join(",")} exit ${exit} in ${record.ms} ms`);
  if (signal?.aborted) throw new AppError("interrupted");
  if (exit !== 0) {
    if (p.signalCode) throw new AppError("cli_timeout");
    const err = classifyFailure(stderr);
    (err as any).record = record;
    throw err;
  }
  return { extraction: parseExtraction(stdout), record };
}
