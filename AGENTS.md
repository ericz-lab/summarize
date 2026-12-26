# Summarize (链接总结)

An ai-space app: the person pastes a link (web page, YouTube, podcast, a PDF URL) or drops a file
(PDF, text, Markdown, audio, video); the app extracts the content with the open-source `summarize`
CLI and shows a summary beside the full text. Every summary stays in a library, and the app's agent
answers questions about it. This directory is its source; what runs is the installed package,
made from it by `space app build summarize`. Licence: MIT (`LICENSE`).

It does not track channels or feeds; it summarises one link or file at a time.

## How it works

1. **Extract** (`src/cli.ts`). The upstream CLI is used for extraction only:
   `summarize <input> --extract --json --format md --firecrawl off --timestamps --timeout 2m
   --max-extract-characters 1000000 --metrics off --no-cache --plain`, plus for links
   `--markdown-mode readability --youtube web --embedded-video auto`. The environment is an
   allowlist (`toolEnv`): PATH, LANG/LC_ALL, proxy variables and SSL_CERT_FILE are passed through;
   HOME, USERPROFILE, XDG_*, TMPDIR point into `$SPACE_APP_DATA_DIR/tool/`; NO_COLOR,
   SUMMARIZE_LOCALE=en, SUMMARIZE_DISABLE_LOCAL_WHISPER_CPP=1 and npm cache settings are set.
   Nothing else: no API key, provider base URL, model, CLI-provider path or transcriber command
   ever reaches the tool, so its own summarising, Firecrawl, Apify, OCR and every transcription
   provider cannot run. The working directory is an empty `tool/work/` (the CLI merges `./.env`).
   The CLI's own `env` report (`hasOpenAIKey`, ...) is stored per run as `run.toolKeysSeen` and
   must always be `[]`. Text and Markdown files are read directly (the CLI refuses them in
   extract mode); local audio/video files never go to the CLI.
   **Which CLI**: a `summarize` binary on PATH that answers `--version`, else
   `npx -y @steipete/summarize@0.26.1` when Node 24+ and npx are on PATH, else the error
   `cli_missing`. The choice is recorded per run (`run.extractor`, `run.argv`, `run.envNames`).
2. **Transcribe** (`src/media.ts`) media without captions: a dropped audio/video file, a direct
   media link (downloaded with every redirect re-checked), or a page whose extraction has no
   transcript (YouTube without captions, podcasts) through `yt-dlp`. The audio is cut with
   `ffmpeg` into 10-minute mono 64 kbit/s MP3 parts (~4.8 MB, under the 25 MB limit) and each part
   goes to `POST $SPACE_API_URL/api/speech/transcribe` (tag `transcribe`); segments are joined with
   the parts' offsets (ffprobe durations). A 503 there is `speech_unavailable` (no speech provider
   on this Space).
3. **Summarise** (`src/summary.ts`): one `ask()` (template `model.ts`) with tag `summary`: a gist
   paragraph, `## Key points`, and for timed media `## Timeline` with `[m:ss]` stamps. Content over
   120,000 characters is cut into parts of at most 100,000 (tag `summary-part`) and the notes are
   merged (tag `summary`); `run.summaryParts` > 1 makes the page say so. No model is named.
4. **Conversation**: not in the page. The one way in is the button ai-space draws over the app, which
   opens a conversation with the agent `reader` beside it. The page says what is open with
   `spaceTalk.context` (id, title, state; never text) and reads its data again on `spaceTalk.onAnswer`;
   both are optional (docs/panel.md#page-context in ai-space). What the agent should be able to do is a
   command in `cli.ts`, described in `agents/reader.md`. The chats of the old question box stay in
   ai-space's chat store under `item:<id>`; deleting an item no longer deletes them.

Processing runs in the server (`src/pipeline.ts`): a queue, two items at a time, followed by the
page over SSE (`GET /api/events`). It survives the tab closing: `launch.idleTimeoutMs` is 2 h and
every run has a deadline of 110 min from the request that queued it, so the Space's idle stop
never cuts a run. On start (and on SIGTERM) items still running are marked `interrupted`; the
page offers Retry (`POST /api/items/:id/retry`: summary only when the text is stored).

**Fetch safety** (`src/urlsafe.ts`): only http(s) links without credentials; a host that is or
resolves to a loopback, private, link-local, CGNAT or multicast address, or a bare/`.local` name,
is refused (`private_address`) unless the setting "Allow links to this computer and its local
network" (`PUT /api/settings {allowPrivate}`) is on. Checked when the item is created and again
when it runs; direct media downloads re-check every redirect. Limit: the CLI and yt-dlp resolve
and follow redirects themselves, so a hostile DNS answer or redirect to a private address after the
check is not caught.

## What a machine needs

- Node.js 24+ with npx (the CLI runs through npx; first run downloads it), or a `summarize`
  binary on PATH.
- `uv` (uvx) for PDFs and for clean Markdown from web pages: the CLI converts with
  `uvx markitdown` (local, no AI). Without uv, web pages still extract as plain text and PDFs fail
  with `pdf_needs_uv`.
- Optional: `yt-dlp` (media links without captions), `ffmpeg`/`ffprobe` (cutting audio; without it
  only an audio file under 25 MB can be transcribed). Each missing one fails only its own case
  (`needs_ytdlp`, `needs_ffmpeg`).
- A speech provider on the Space for media without captions; a model for summaries.

## Files

- `space.yaml`: spec 2; the agent `reader`; `idleTimeoutMs: 7200000`; backup excludes `tool/`, `work/`.
- `server.ts`: routes (`/api/items`, `/api/items/:id`, `.../resummarize`, `.../retry`,
  `.../markdown`, `.../media`, `/api/events`, `/api/status`, `/api/settings`).
- `agents/reader.md`: the Reader, the app's agent. It reads untrusted text, so its only allowed tool is
  `bun cli.ts`, which writes nothing, and it keeps no memory.
- `cli.ts`: the Reader's commands (`list`, `show`, `text`) on the data directory, opened read-only, so
  they work in a read-only sandbox and while the app is stopped. Not `src/cli.ts`, the upstream tool.
- `src/cli.ts` CLI runner and JSON parsing; `src/media.ts` audio, splitting, speech;
  `src/pipeline.ts` queue; `src/summary.ts` prompts; `src/db.ts` storage; `src/urlsafe.ts`;
  `src/kinds.ts`; `src/http.ts` input checks and the Markdown download; `src/errors.ts` codes;
  `src/shared.ts` timestamp links (server and page).
- `public/`: `index.html`, `app.ts` (zh/en dictionaries, every error code in both), `md.ts` (own
  escaping Markdown renderer: no raw HTML, only http(s) links, `rel="noopener noreferrer"`,
  images shown as alt text), `style.css` (template tokens).
- `tests/server.test.ts`, `tests/cli.test.ts`; `third_party/summarize/` upstream licence and attribution.

## Data (`$SPACE_APP_DATA_DIR`)

- `summarize.db`: `items` (source_url, file_name, kind web/youtube/podcast/pdf/file/audio/video,
  title, site, duration, word_count, status queued/extracting/transcribing/summarising/done/failed,
  error_code, error_detail, extracted Markdown, segments JSON, summary Markdown, options JSON,
  run JSON (extractor, argv, envNames, steps with ms, summaryParts, speechProvider,
  transcriptSource, toolKeysSeen), progress JSON, timestamps, deadline_at); `settings`.
- `uploads/<id>/<file>`: dropped files. `work/<id>/`: temporary audio, removed after each run.
- `tool/`: the CLI's isolated home, npm and uv caches, temp; safe to delete.

## Upstream

github.com/steipete/summarize, MIT, commit d8c49b4, npm `@steipete/summarize` 0.26.1. Read its
`.agents/skills/summarize/SKILL.md`, `docs/extract-only.md`, `docs/youtube.md`, `docs/media.md`,
`docs/config.md`. To update: read the CHANGELOG of the new version for new flags, providers or
environment variables that could reach AI (anything that reads a key, a config file or calls a
model in extract mode), adjust `extractArgs`/`toolEnv`, raise `PINNED_VERSION` in `src/cli.ts`,
then run the checks below and one link, one YouTube video with captions and one PDF.

## Rules (from the template)

Keep `/_space/usage.js`, `/_space/feedback.js` and `/_space/talk.js` in `index.html`; every visible string in both
dictionaries; the theme script in `<head>`; tokens, not fixed colours; full-bleed; one filled
button per screen; relative URLs; never name a model; never pass a key to a tool.

- **System bar.** Inside ai-space the page's header folds away and the panel's one bar stands over it.
  Every control in the header the person needs carries `data-space-item` (`="main"` for the main
  action, `="back"` for the way out of what is open), or it cannot be reached there; the logo, the name,
  中 / EN and the theme button do not. Keep the `bar.js` line in `<head>` and the `space-bar` listener in
  `app.ts` (docs/app-spec.md#the-system-bar in ai-space). What sits under the header reads its
  height from `--bar` in `style.css`, which is 0 there.

## Checks and deploy

- `bun test` in this directory (use a temporary HOME on the Mac).
- `space app build summarize`, then `curl -s $API/api/apps/summarize`.
- Look at the page at 1440 and 375 px, zh and en, light and dark.
- Deploy channel: `space app build summarize` on the machine (no git remote).
