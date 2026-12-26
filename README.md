# Summarize（链接总结）

Paste a link or drop a file and get a summary beside the full text, for web pages, videos, podcasts and documents.

粘贴一个链接或拖入一个文件，在全文旁边得到一份总结，适用于网页、视频、播客和文档。

An app for [ai-space](https://github.com/ericz-lab/ai-space): an open-source agent skill with a page, so the work happens in a window instead of a terminal.

## Skill source

This app is built on work by other people. The skill is theirs; this repository adds the page and the server around it.

| Skill | Author | Licence | Commit used | Where it is here | Changes |
| --- | --- | --- | --- | --- | --- |
| [summarize](https://github.com/steipete/summarize) | steipete | MIT | `d8c49b4 (npm @steipete/summarize 0.26.1)` | run with npx at a pinned version; licence and notice in third_party/summarize/ | used for extraction only: its own summarising and transcription providers never run; summaries, the Reader agent and transcription go through the Space |

The upstream licence file is kept with each copy. Every AI capability (the agent, text, pictures, speech) goes through the Space's own interfaces; the app holds no model key.

## Install

```sh
space app install summarize
```

or from the app catalog in the Space's panel.

## What it needs

Node 24 or newer on the machine (or a `summarize` binary on PATH). PDFs need `uv`. Media without captions needs the Space's speech service; for links also `yt-dlp` and `ffmpeg`.

## Develop

`AGENTS.md` describes the files, the data layout and the checks. `bun test` runs the tests.

## Licence

MIT. See `LICENSE`.
