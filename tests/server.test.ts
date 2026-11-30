import { test, expect, describe } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Store } from "../src/db.ts";
import { parseLink, checkLinkTarget, isPrivateAddress } from "../src/urlsafe.ts";
import { AppError, codeOf, ERROR_CODES } from "../src/errors.ts";
import { toolEnv, extractArgs, parseExtraction, classifyFailure, nodeMajor, countWords, type ToolDirs } from "../src/cli.ts";
import { joinSegments, timedText, clock, mediaKindOfName } from "../src/media.ts";
import { kindOfLink, fileKind } from "../src/kinds.ts";
import { timeLink, parseClock } from "../src/shared.ts";
import { summarise, splitText, singlePrompt, SINGLE_CALL_CHARS, tidy } from "../src/summary.ts";
import { parseOptions, sanitizeFileName, markdownExport } from "../src/http.ts";
import { render, inline } from "../public/md.ts";

const code = async (p: Promise<unknown> | (() => unknown)) => {
  try { typeof p === "function" ? p() : await p; } catch (e) { return (e as AppError).code; }
  return null;
};

describe("link checks", () => {
  test("only http(s), no credentials", async () => {
    expect(parseLink("example.com/a").toString()).toBe("https://example.com/a");
    expect(await code(() => parseLink("file:///etc/passwd"))).toBe("url_scheme");
    expect(await code(() => parseLink("javascript:alert(1)"))).toBe("url_scheme");
    expect(await code(() => parseLink("https://u:p@example.com/"))).toBe("bad_url");
    expect(await code(() => parseLink("   "))).toBe("no_input");
  });
  test("private addresses", () => {
    for (const a of ["127.0.0.1", "10.1.2.3", "172.16.0.1", "192.168.3.48", "169.254.1.1", "100.64.0.1", "0.0.0.0", "::1", "fe80::1", "fd00::1", "::ffff:127.0.0.1", "::ffff:7f00:1"]) expect(isPrivateAddress(a)).toBe(true);
    for (const a of ["93.184.216.34", "1.1.1.1", "2606:4700:4700::1111"]) expect(isPrivateAddress(a)).toBe(false);
  });
  test("refused unless the setting is on", async () => {
    const resolver = async (h: string) => (h === "evil.example" ? ["192.168.1.2"] : ["93.184.216.34"]);
    expect(await code(checkLinkTarget(new URL("http://127.0.0.1:8700/"), false, resolver))).toBe("private_address");
    expect(await code(checkLinkTarget(new URL("http://localhost/"), false, resolver))).toBe("private_address");
    expect(await code(checkLinkTarget(new URL("http://nas/"), false, resolver))).toBe("private_address");
    expect(await code(checkLinkTarget(new URL("http://evil.example/"), false, resolver))).toBe("private_address");
    expect(await code(checkLinkTarget(new URL("http://[::1]/"), false, resolver))).toBe("private_address");
    expect(await code(checkLinkTarget(new URL("https://example.com/"), false, resolver))).toBe(null);
    expect(await code(checkLinkTarget(new URL("http://127.0.0.1/"), true, resolver))).toBe(null);
    expect(await code(checkLinkTarget(new URL("https://nx.example/"), false, async () => { throw new Error("ENOTFOUND"); }))).toBe("dns_failed");
  });
});

describe("the CLI runs extraction only", () => {
  const dirs: ToolDirs = { home: "/data/tool/home", work: "/data/tool/work", tmp: "/data/tool/tmp" };
  test("environment is an allowlist: no key reaches the tool", () => {
    const env = toolEnv(dirs, {
      PATH: "/usr/bin", HOME: "/Users/someone", OPENAI_API_KEY: "sk-fake", GROQ_API_KEY: "x", GEMINI_API_KEY: "x", FIRECRAWL_API_KEY: "x",
      APIFY_API_TOKEN: "x", ANTHROPIC_API_KEY: "x", SUMMARIZE_MODEL: "openai/gpt-5", SPACE_APP_TOKEN: "t", SUMMARIZE_ONNX_PARAKEET_CMD: "x",
      SUMMARIZE_WHISPER_CPP_BINARY: "x", CLAUDE_PATH: "x", OPENAI_BASE_URL: "x", ELEVENLABS_API_KEY: "x", HTTPS_PROXY: "http://proxy:1",
    });
    for (const k of Object.keys(env)) expect(k).not.toMatch(/KEY|TOKEN|MODEL|_CMD|BINARY|BASE_URL|CLAUDE|SPACE_/);
    expect(env.HOME).toBe(dirs.home);
    expect(env.SUMMARIZE_DISABLE_LOCAL_WHISPER_CPP).toBe("1");
    expect(env.HTTPS_PROXY).toBe("http://proxy:1");
    expect(env.PATH).toBe("/usr/bin");
  });
  test("flags: extract, JSON, no firecrawl, captions only, readability for links", () => {
    const url = extractArgs("https://example.com", true);
    for (const f of ["--extract", "--json", "--timestamps", "--max-extract-characters"]) expect(url).toContain(f);
    expect(url.slice(url.indexOf("--firecrawl"), url.indexOf("--firecrawl") + 2)).toEqual(["--firecrawl", "off"]);
    expect(url.slice(url.indexOf("--youtube"), url.indexOf("--youtube") + 2)).toEqual(["--youtube", "web"]);
    expect(url.slice(url.indexOf("--markdown-mode"), url.indexOf("--markdown-mode") + 2)).toEqual(["--markdown-mode", "readability"]);
    expect(url.join(" ")).not.toMatch(/--cli|--model|llm|--diarize|--slides|--transcriber/);
    expect(extractArgs("/x/a.pdf", false)).not.toContain("--markdown-mode");
  });
  test("parses the JSON envelope", () => {
    const x = parseExtraction(JSON.stringify({
      extracted: { title: "T", siteName: "YouTube", content: "Transcript:\n[0:12] Hi", wordCount: 3, transcriptSource: "captionTracks",
        transcriptSegments: [{ startMs: 12645, endMs: 14015, text: "Hi" }], mediaDurationSeconds: 844, isVideoOnly: false },
    }));
    expect(x).toMatchObject({ title: "T", site: "YouTube", wordCount: 3, duration: 844, hasTranscript: true });
    expect(x.segments).toEqual([{ start: 12.645, end: 14.015, text: "Hi" }]);
    expect(() => parseExtraction("not json")).toThrow();
    expect(() => parseExtraction(JSON.stringify({ extracted: { content: "  " } }))).toThrow();
    const none = parseExtraction(JSON.stringify({ extracted: { content: "desc", transcriptSource: null } }));
    expect(none.hasTranscript).toBe(false);
    expect(parseExtraction(JSON.stringify({ env: { hasOpenAIKey: true, hasXaiKey: false }, extracted: { content: "x" } })).keysSeen).toEqual(["hasOpenAIKey"]);
  });
  test("failures map to codes", () => {
    expect(classifyFailure("Media file transcription requires one of the following:").detail).toBe("needs_transcription");
    expect(classifyFailure("markitdown failed: uvx not found").code).toBe("pdf_needs_uv");
    expect(classifyFailure("boom").code).toBe("cli_failed");
    expect(nodeMajor("v25.6.1")).toBe(25);
    expect(nodeMajor("v22.1.0")).toBe(22);
  });
});

describe("media", () => {
  test("segments join on one timeline", () => {
    const joined = joinSegments([
      { offset: 0, segments: [{ start: 1, end: 2, text: "a" }], text: "a" },
      { offset: 600.5, segments: [{ start: 0.5, end: 3, text: " b " }], text: "b" },
      { offset: 1200, segments: [], text: "whole part", duration: 30 },
    ]);
    expect(joined).toEqual([{ start: 1, end: 2, text: "a" }, { start: 601, end: 603.5, text: "b" }, { start: 1200, end: 1230, text: "whole part" }]);
    expect(timedText(joined)).toBe("[0:01] a\n[10:01] b\n[20:00] whole part");
    expect(clock(3723)).toBe("1:02:03");
  });
  test("kinds", () => {
    expect(mediaKindOfName("talk.MP3")).toBe("audio");
    expect(fileKind("a.pdf")).toBe("pdf");
    expect(fileKind("notes.md")).toBe("file");
    expect(fileKind("clip.mov")).toBe("video");
    expect(fileKind("x.exe")).toBe(null);
    expect(kindOfLink(new URL("https://youtu.be/abc"), null)).toBe("youtube");
    expect(kindOfLink(new URL("https://example.com/a.pdf"), null)).toBe("pdf");
    expect(kindOfLink(new URL("https://podcasts.apple.com/x"), null)).toBe("podcast");
    expect(kindOfLink(new URL("https://example.com/post"), { mediaType: null, transcriptSource: null, isVideoOnly: false })).toBe("web");
  });
  test("timestamp links open the source at that time", () => {
    expect(timeLink({ url: "https://www.youtube.com/watch?v=arj7oStGLkU" }, 75.4)).toBe("https://www.youtube.com/watch?v=arj7oStGLkU&t=75s");
    expect(timeLink({ url: "https://youtu.be/abc" }, 5)).toBe("https://www.youtube.com/watch?v=abc&t=5s");
    expect(timeLink({ url: "https://x.example/a.mp3" }, 5)).toBe("https://x.example/a.mp3#t=5");
    expect(timeLink({ url: null, mediaHref: "api/items/3/media" }, 9)).toBe("api/items/3/media#t=9");
    expect(timeLink({ url: "https://example.com/post" }, 5)).toBe(null);
    expect(parseClock("1:02:03")).toBe(3723);
    expect(parseClock("4:65")).toBe(null);
  });
});

describe("summary", () => {
  const base = { title: "T", source: "https://x", kind: "web" as const, timed: false, options: { length: "short" as const, language: "zh" as const } };
  test("one call with tag summary for content that fits", async () => {
    const calls: { tag: string; prompt: string }[] = [];
    const r = await summarise({ ...base, text: "hello" }, async (prompt, o) => { calls.push({ tag: o.tag, prompt }); return "```markdown\nGist.\n\n## 要点\n- a\n```"; });
    expect(calls.map((c) => c.tag)).toEqual(["summary"]);
    expect(calls[0].prompt).toContain("Simplified Chinese");
    expect(calls[0].prompt).toContain("## 要点");
    expect(r).toEqual({ markdown: "Gist.\n\n## 要点\n- a", parts: 1 });
  });
  test("long content: parts then a merge", async () => {
    const text = ("line of text ".repeat(9) + "\n").repeat(Math.ceil((SINGLE_CALL_CHARS * 2.5) / 118));
    const tags: string[] = [];
    const progress: string[] = [];
    const r = await summarise({ ...base, text }, async (_p, o) => { tags.push(o.tag); return "- note"; }, (a, b) => progress.push(`${a}/${b}`));
    expect(tags.filter((t) => t === "summary-part").length).toBe(r.parts);
    expect(tags.at(-1)).toBe("summary");
    expect(r.parts).toBeGreaterThan(1);
    expect(progress.at(-1)).toBe(`${r.parts + 1}/${r.parts + 1}`);
    for (const p of splitText(text)) expect(p.length).toBeLessThanOrEqual(100_000);
  });
  test("a timeline only for timed media", () => {
    expect(singlePrompt({ ...base, text: "x" })).not.toContain("Timeline");
    expect(singlePrompt({ ...base, kind: "youtube", timed: true, options: { length: "long", language: "en" }, text: "[0:01] x" })).toContain("## Timeline");
    expect(tidy("  plain ")).toBe("plain");
  });
});

describe("storage", () => {
  test("items round-trip and interrupted runs are marked", () => {
    const store = new Store(join(mkdtempSync(join(tmpdir(), "sum-")), "t.db"));
    const a = store.create({ source_url: "https://x", options: { length: "medium", language: "en" }, deadline_at: 1 });
    expect(a.status).toBe("queued");
    store.update(a.id, { status: "transcribing", progress: { step: "transcribing", part: 2, parts: 5 }, segments: [{ start: 0, end: 1, text: "a" }] });
    expect(store.get(a.id)!.progress).toEqual({ step: "transcribing", part: 2, parts: 5 });
    const b = store.create({ file_name: "a.pdf", kind: "pdf", options: { length: "short", language: "zh" }, deadline_at: 1 });
    store.update(b.id, { status: "done", summary: "s" });
    expect(store.markInterrupted()).toBe(1);
    expect(store.get(a.id)).toMatchObject({ status: "failed", error_code: "interrupted", progress: null });
    expect(store.get(b.id)!.status).toBe("done");
    expect(store.list().map((r) => r.id)).toEqual([b.id, a.id]);
    store.setSetting("allowPrivate", "1");
    expect(store.setting("allowPrivate")).toBe("1");
    expect(store.delete(a.id)).toBe(true);
    expect(store.get(a.id)).toBe(null);
  });
});

describe("input validation and errors", () => {
  test("options", async () => {
    expect(parseOptions({ length: "long", language: "auto" })).toEqual({ length: "long", language: "auto" });
    expect(parseOptions({}, { length: "short", language: "zh" })).toEqual({ length: "short", language: "zh" });
    expect(await code(() => parseOptions({ length: "xxl" }))).toBe("bad_options");
  });
  test("file names", () => {
    expect(sanitizeFileName("../../etc/passwd")).toBe("passwd");
    expect(sanitizeFileName("..\\a<b>.pdf")).toBe("a_b_.pdf");
    expect(sanitizeFileName(".hidden.md")).toBe("hidden.md");
    expect(sanitizeFileName("x".repeat(300) + ".pdf").length).toBe(120);
    expect(sanitizeFileName("x".repeat(300) + ".pdf").endsWith(".pdf")).toBe(true);
  });
  test("codes", () => {
    expect(new AppError("not_found").status).toBe(404);
    expect(codeOf(new Error("x")).code).toBe("internal");
    expect(ERROR_CODES).toContain("speech_unavailable");
  });
  test("markdown export", () => {
    const { name, text } = markdownExport({ id: 1, title: "A/B: c", source_url: "https://x.example/", summary: "S", extracted: "F" } as any);
    expect(name).toBe("A B c.md");
    expect(text).toContain("Source: <https://x.example/>");
    expect(text).toContain("## Summary\n\nS");
    expect(text).toContain("## Full text\n\nF");
  });
  test("words", () => {
    expect(countWords("hello world")).toBe(2);
    expect(countWords("你好 world")).toBe(3);
  });
});

describe("the Markdown renderer escapes untrusted text", () => {
  test("no raw HTML, only http(s) links", () => {
    const html = render('<script>alert(1)</script>\n\n[x](javascript:alert(1)) [y](https://e.com/a?b=1&c=2) <img src=x onerror=alert(1)>\n\n![pic](https://e.com/p.png)');
    expect(html).not.toContain("<script");
    expect(html).not.toContain("<img");
    expect(html).not.toContain('href="javascript');
    expect(html).toContain('<a href="https://e.com/a?b=1&amp;c=2" target="_blank" rel="noopener noreferrer">y</a>');
    expect(html).toContain('<span class="img-alt">pic</span>');
  });
  test("blocks", () => {
    const html = render("# H\n\nGist **bold** and `co<de>`.\n\n## 要点\n- one\n- two\n  - nested\n\n1. a\n2. b\n\n| a | b |\n|---|---|\n| 1 | 2 |\n\n```\n<x>\n```\n\n> quote");
    expect(html).toContain("<h2>H</h2>");
    expect(html).toContain("<strong>bold</strong>");
    expect(html).toContain("<code>co&lt;de&gt;</code>");
    expect(html).toContain("<ul><li>one</li><li>two<ul><li>nested</li></ul></li></ul>");
    expect(html).toContain("<ol><li>a</li><li>b</li></ol>");
    expect(html).toContain("<th>a</th>");
    expect(html).toContain("<pre><code>&lt;x&gt;</code></pre>");
    expect(html).toContain("<blockquote>");
  });
  test("timestamps become links when the source has a time link", () => {
    const html = inline("[1:05] start", { time: (s) => `https://www.youtube.com/watch?v=a&t=${s}s` });
    expect(html).toBe('<a class="ts" href="https://www.youtube.com/watch?v=a&amp;t=65s" target="_blank" rel="noopener noreferrer">1:05</a> start');
    expect(inline("[1:05] x")).toBe('<span class="ts">1:05</span> x');
    expect(render("a\nb", { breaks: true })).toBe("<p>a<br>b</p>");
    expect(inline("see https://e.com/x.")).toBe('see <a href="https://e.com/x" target="_blank" rel="noopener noreferrer">https://e.com/x</a>.');
  });
});

describe("the pipeline", () => {
  test("a text file goes extract → summary and reports every step as an event", async () => {
    const { Pipeline } = await import("../src/pipeline.ts");
    const { toolDirs } = await import("../src/cli.ts");
    const { mkdirSync, writeFileSync } = await import("node:fs");
    const dataDir = mkdtempSync(join(tmpdir(), "sum-p-"));
    const store = new Store(join(dataDir, "t.db"));
    const tags: string[] = [];
    const p = new Pipeline({ store, dataDir, dirs: toolDirs(dataDir), allowPrivate: () => false, ask: async (_q, o) => { tags.push(o.tag); return "Gist.\n\n## Key points\n- a"; } });
    const item = store.create({ file_name: "notes.md", kind: "file", title: "notes.md", options: { length: "short", language: "en" }, deadline_at: Date.now() + 60_000 });
    mkdirSync(p.uploadDir(item.id), { recursive: true });
    writeFileSync(join(p.uploadDir(item.id), "notes.md"), "# Garden report\n\nWe planted eighteen roofs.");
    const seen: string[] = [];
    const done = new Promise<void>((resolve) => p.subscribe((e) => { if (e.type === "item") { seen.push(e.item.status); if (e.item.status === "done" || e.item.status === "failed") resolve(); } }));
    p.enqueue(item.id, "full");
    await done;
    const out = store.get(item.id)!;
    expect(out.status).toBe("done");
    expect(out.title).toBe("notes.md");
    expect(out.word_count).toBe(7);
    expect(out.summary).toContain("## Key points");
    expect(out.run.extractor).toBe("direct");
    expect(out.run.steps.map((s) => s.step)).toEqual(["extract", "summarise"]);
    expect(tags).toEqual(["summary"]);
    expect(seen).toContain("extracting");
    expect(seen).toContain("summarising");
  });
  test("a model failure is stored as model_failed", async () => {
    const { Pipeline } = await import("../src/pipeline.ts");
    const { toolDirs } = await import("../src/cli.ts");
    const dataDir = mkdtempSync(join(tmpdir(), "sum-p-"));
    const store = new Store(join(dataDir, "t.db"));
    const p = new Pipeline({ store, dataDir, dirs: toolDirs(dataDir), allowPrivate: () => false, ask: async () => { throw new Error("no runtime"); } });
    const item = store.create({ source_url: "https://x", options: { length: "short", language: "en" }, deadline_at: Date.now() + 60_000 });
    store.update(item.id, { extracted: "Some text", kind: "web" });
    const done = new Promise<void>((resolve) => p.subscribe((e) => { if (e.type === "item" && e.item.status === "failed") resolve(); }));
    p.enqueue(item.id, "summary");
    await done;
    expect(store.get(item.id)).toMatchObject({ status: "failed", error_code: "model_failed", error_detail: "no runtime" });
  });
});

describe("speech through ai-space", () => {
  test("503 is speech_unavailable, other failures speech_failed, segments kept", async () => {
    const { transcribePart } = await import("../src/media.ts");
    let mode = 503;
    const fake = Bun.serve({ port: 0, hostname: "127.0.0.1", async fetch(req) {
      const form = await req.formData();
      if (form.get("tag") !== "transcribe" || !(form.get("file") instanceof Blob)) return Response.json({ ok: false }, { status: 400 });
      if (mode === 503) return Response.json({ ok: false, error: "no speech provider is set up on this space" }, { status: 503 });
      if (mode === 502) return Response.json({ ok: false, error: "provider failed" }, { status: 502 });
      return Response.json({ ok: true, text: "hi", language: "en", provider: "gpu", segments: [{ start: 0, end: 1.5, text: "hi" }] });
    } });
    const old = { u: process.env.SPACE_API_URL, t: process.env.SPACE_APP_TOKEN };
    process.env.SPACE_API_URL = `http://127.0.0.1:${fake.port}`;
    process.env.SPACE_APP_TOKEN = "test";
    const file = join(mkdtempSync(join(tmpdir(), "sum-s-")), "a.mp3");
    await Bun.write(file, "fake audio");
    try {
      expect(await code(transcribePart(file, ""))).toBe("speech_unavailable");
      mode = 502;
      expect(await code(transcribePart(file, ""))).toBe("speech_failed");
      mode = 200;
      expect(await transcribePart(file, "")).toEqual({ text: "hi", language: "en", provider: "gpu", segments: [{ start: 0, end: 1.5, text: "hi" }] });
    } finally {
      fake.stop(true);
      if (old.u === undefined) delete process.env.SPACE_API_URL; else process.env.SPACE_API_URL = old.u;
      if (old.t === undefined) delete process.env.SPACE_APP_TOKEN; else process.env.SPACE_APP_TOKEN = old.t;
    }
  });
});
