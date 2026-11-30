// Summarize's server: the page, its API and the chat proxy on the port ai-space gives it, loopback
// only. Bun built-ins only: `space app build` packs these files as they are.
import page from "./public/index.html";
import { join } from "node:path";
import { mkdirSync, rmSync, existsSync } from "node:fs";
import { Store, type Options, type Item } from "./src/db.ts";
import { Pipeline, listRow, RUN_DEADLINE_MS } from "./src/pipeline.ts";
import { AppError, errorResponse } from "./src/errors.ts";
import { parseLink, checkLinkTarget } from "./src/urlsafe.ts";
import { fileKind } from "./src/kinds.ts";
import { findRunner, toolDirs } from "./src/cli.ts";
import { findTools } from "./src/media.ts";
import { parseOptions, sanitizeFileName, markdownExport, MAX_UPLOAD } from "./src/http.ts";
import { ask } from "./model.ts";

const port = Number(process.env.PORT) || 8710;
const dataDir = process.env.SPACE_APP_DATA_DIR || join(import.meta.dir, "data");
mkdirSync(dataDir, { recursive: true });
const store = new Store(join(dataDir, "summarize.db"));
const dirs = toolDirs(dataDir);
const interrupted = store.markInterrupted();
if (interrupted) console.log(`summarize: ${interrupted} item(s) were interrupted by the last stop; they can be retried`);

const pipeline = new Pipeline({
  store, dataDir, dirs, ask,
  allowPrivate: () => store.setting("allowPrivate") === "1",
});

const json = (data: unknown, status = 200) => Response.json(data, { status });
const idOf = (req: { params: { id: string } }) => {
  const id = Number(req.params.id);
  if (!Number.isInteger(id) || id <= 0) throw new AppError("not_found");
  return id;
};
const itemOr404 = (id: number): Item => {
  const item = store.get(id);
  if (!item) throw new AppError("not_found");
  return item;
};
const wrap = <T extends any[]>(fn: (...a: T) => Response | Promise<Response>) => async (...a: T) => {
  try { return await fn(...a); } catch (e) { return errorResponse(e); }
};

async function createItem(req: Request): Promise<Response> {
  const type = req.headers.get("content-type") ?? "";
  if (type.startsWith("multipart/form-data")) {
    const form = await req.formData();
    const file = form.get("file");
    const url = String(form.get("url") ?? "").trim();
    if (file && url) throw new AppError("both_inputs");
    if (!(file instanceof Blob) || !file.size) throw new AppError("no_input");
    if (file.size > MAX_UPLOAD) throw new AppError("file_too_large");
    const name = sanitizeFileName((file as File).name || "file");
    const kind = fileKind(name);
    if (!kind) throw new AppError("file_type");
    const options = parseOptions({ length: form.get("length"), language: form.get("language") });
    const item = store.create({ file_name: name, kind, title: name, options, deadline_at: Date.now() + RUN_DEADLINE_MS });
    const dir = pipeline.uploadDir(item.id);
    mkdirSync(dir, { recursive: true });
    await Bun.write(join(dir, name), file);
    pipeline.emit({ type: "item", item: listRow(item) });
    pipeline.enqueue(item.id, "full");
    return json({ ok: true, item }, 201);
  }
  const body = (await req.json().catch(() => null)) as any;
  if (!body || typeof body !== "object") throw new AppError("no_input");
  if (body.file) throw new AppError("both_inputs");
  const url = parseLink(String(body.url ?? ""));
  const options = parseOptions(body);
  // Checked again when the run starts (the setting may change in between).
  await checkLinkTarget(url, store.setting("allowPrivate") === "1");
  const item = store.create({ source_url: url.toString(), title: null, options, deadline_at: Date.now() + RUN_DEADLINE_MS });
  pipeline.emit({ type: "item", item: listRow(item) });
  pipeline.enqueue(item.id, "full");
  return json({ ok: true, item }, 201);
}

function requeue(id: number, mode: "full" | "summary", options?: Options) {
  if (pipeline.isActive(id)) throw new AppError("busy");
  const item = store.update(id, { status: "queued", error_code: null, error_detail: null, progress: null, deadline_at: Date.now() + RUN_DEADLINE_MS, ...(options ? { options } : {}) })!;
  pipeline.emit({ type: "item", item: listRow(item) });
  pipeline.enqueue(id, mode);
  return item;
}

function events(req: Request): Response {
  let off = () => {};
  let ping: ReturnType<typeof setInterval>;
  const enc = new TextEncoder();
  const stream = new ReadableStream({
    start(ctl) {
      const send = (text: string) => { try { ctl.enqueue(enc.encode(text)); } catch {} };
      send(": connected\n\n");
      off = pipeline.subscribe((e) => send(`data: ${JSON.stringify(e)}\n\n`));
      ping = setInterval(() => send(": keepalive\n\n"), 15_000);
      req.signal.addEventListener("abort", () => { off(); clearInterval(ping); try { ctl.close(); } catch {} });
    },
    cancel() { off(); clearInterval(ping); },
  });
  return new Response(stream, { headers: { "content-type": "text/event-stream", "cache-control": "no-cache", connection: "keep-alive" } });
}

/** /space/chat/* → ${SPACE_API_URL}/api/chat/* with the app's token (core docs/chat.md). */
async function chatProxy(req: Request, url: URL): Promise<Response> {
  const base = process.env.SPACE_API_URL, token = process.env.SPACE_APP_TOKEN;
  if (!base || !token) return json({ ok: false, error: "the Space API is not reachable" }, 503);
  const target = new URL(`/api/chat/${url.pathname.slice("/space/chat/".length)}${url.search}`, base);
  const headers = new Headers({ authorization: `Bearer ${token}` });
  for (const h of ["content-type", "accept", "content-length", "if-none-match"]) {
    const v = req.headers.get(h);
    if (v) headers.set(h, v);
  }
  const hasBody = !["GET", "HEAD"].includes(req.method);
  let res: Response;
  try {
    res = await fetch(target, { method: req.method, headers, body: hasBody ? req.body : undefined, signal: req.signal, timeout: false, redirect: "manual" } as RequestInit);
  } catch {
    return json({ ok: false, error: "the Space API is not reachable" }, 502);
  }
  const out = new Headers();
  for (const h of ["content-type", "cache-control", "etag", "content-length"]) {
    const v = res.headers.get(h);
    if (v) out.set(h, v);
  }
  return new Response(res.body, { status: res.status, headers: out });
}

async function media(req: Request, item: Item): Promise<Response> {
  if (!item.file_name || !["audio", "video", "pdf"].includes(item.kind ?? "")) throw new AppError("not_found");
  const path = join(pipeline.uploadDir(item.id), item.file_name);
  if (!existsSync(path)) throw new AppError("not_found");
  const file = Bun.file(path);
  const size = file.size;
  const headers: Record<string, string> = { "content-type": item.kind === "pdf" ? "application/pdf" : file.type || "application/octet-stream", "accept-ranges": "bytes", "x-content-type-options": "nosniff", "cache-control": "private, max-age=3600" };
  const range = req.headers.get("range")?.match(/^bytes=(\d*)-(\d*)$/);
  if (range) {
    let start = range[1] ? Number(range[1]) : size - Number(range[2]);
    let end = range[1] && range[2] ? Number(range[2]) : size - 1;
    start = Math.max(0, start); end = Math.min(size - 1, end);
    if (start > end) return new Response(null, { status: 416, headers: { "content-range": `bytes */${size}` } });
    return new Response(file.slice(start, end + 1), { status: 206, headers: { ...headers, "content-range": `bytes ${start}-${end}/${size}`, "content-length": String(end - start + 1) } });
  }
  return new Response(file, { headers });
}

async function deleteItem(id: number): Promise<Response> {
  itemOr404(id);
  pipeline.cancel(id);
  store.delete(id);
  rmSync(pipeline.uploadDir(id), { recursive: true, force: true });
  rmSync(pipeline.workDir(id), { recursive: true, force: true });
  // The item's conversations go with it.
  const base = process.env.SPACE_API_URL, token = process.env.SPACE_APP_TOKEN;
  if (base && token) {
    await fetch(new URL(`/api/chat/threads?scope=${encodeURIComponent(`item:${id}`)}`, base), { method: "DELETE", headers: { authorization: `Bearer ${token}` } }).catch(() => {});
  }
  pipeline.emit({ type: "deleted", id });
  return json({ ok: true });
}

const server = Bun.serve({
  hostname: "127.0.0.1",
  port,
  // Bun closes a request idle for 10 s by default; a stream or a model call can be quiet longer.
  idleTimeout: 255,
  // Without this Bun serves the page in development mode, whose hot-reload socket stays open while
  // the page is; the Space counts that as use and refuses to upgrade or stop the app.
  development: false,
  maxRequestBodySize: MAX_UPLOAD + 1024 * 1024,
  routes: {
    "/": page,
    "/healthz": new Response("ok"),
    "/api/status": {
      GET: wrap(async () => {
        const runner = await findRunner(dirs);
        const tools = findTools(process.env.PATH);
        return json({ ok: true, cli: runner.kind === "missing" ? null : runner.label, node: runner.kind === "missing" ? runner.node ?? null : undefined, ytDlp: !!tools.ytDlp, ffmpeg: !!tools.ffmpeg, allowPrivate: store.setting("allowPrivate") === "1" });
      }),
    },
    "/api/settings": {
      PUT: wrap(async (req: Request) => {
        const body = (await req.json().catch(() => ({}))) as any;
        if (typeof body.allowPrivate !== "boolean") throw new AppError("bad_options");
        store.setSetting("allowPrivate", body.allowPrivate ? "1" : "0");
        return json({ ok: true, allowPrivate: body.allowPrivate });
      }),
    },
    "/api/events": { GET: (req: Request) => events(req) },
    "/api/items": {
      GET: wrap(() => json({ ok: true, items: store.list() })),
      POST: wrap(createItem),
    },
    "/api/items/:id": {
      GET: wrap((req) => json({ ok: true, item: itemOr404(idOf(req)) })),
      DELETE: wrap((req) => deleteItem(idOf(req))),
    },
    "/api/items/:id/resummarize": {
      POST: wrap(async (req) => {
        const id = idOf(req);
        const item = itemOr404(id);
        if (!item.extracted) throw new AppError("extract_empty");
        const options = parseOptions((await req.json().catch(() => ({}))) as any, item.options);
        return json({ ok: true, item: requeue(id, "summary", options) });
      }),
    },
    "/api/items/:id/retry": {
      POST: wrap((req) => {
        const id = idOf(req);
        const item = itemOr404(id);
        // Retry what failed: the summary alone when the extraction is already stored.
        return json({ ok: true, item: requeue(id, item.extracted ? "summary" : "full") });
      }),
    },
    "/api/items/:id/markdown": {
      GET: wrap((req) => {
        const item = itemOr404(idOf(req));
        const { name, text } = markdownExport(item);
        return new Response(text, { headers: { "content-type": "text/markdown; charset=utf-8", "content-disposition": `attachment; filename="${name.replace(/[^\x20-\x7e]|"/g, "_")}"; filename*=UTF-8''${encodeURIComponent(name)}` } });
      }),
    },
    "/api/items/:id/media": { GET: wrap((req) => media(req, itemOr404(idOf(req)))) },
  },
  async fetch(req) {
    const url = new URL(req.url);
    if (url.pathname.startsWith("/space/chat/")) return chatProxy(req, url);
    return json({ ok: false, error: "not_found" }, 404);
  },
});

function shutdown() {
  pipeline.stopAll();
  store.markInterrupted();
  server.stop(true);
  process.exit(0);
}
process.on("SIGTERM", shutdown);
process.on("SIGINT", shutdown);

console.log(`summarize listening on http://127.0.0.1:${port}`);
