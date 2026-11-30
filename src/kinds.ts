// What kind of thing a link or a file is, and how a timestamp opens the source at that moment.
import { extname } from "node:path";
import type { Kind } from "./db.ts";
import type { Extraction } from "./cli.ts";
import { mediaKindOfName } from "./media.ts";
import { isYouTube } from "./shared.ts";
export { isYouTube, timeLink } from "./shared.ts";

const PODCAST_HOSTS = ["podcasts.apple.com", "open.spotify.com", "overcast.fm", "pca.st", "castbox.fm", "podbean.com", "anchor.fm", "xiaoyuzhoufm.com", "ximalaya.com", "pocketcasts.com", "podcasts.google.com"];
export function isPodcastHost(url: URL): boolean {
  const h = url.hostname.toLowerCase().replace(/^www\./, "");
  return PODCAST_HOSTS.some((p) => h === p || h.endsWith(`.${p}`));
}

export function directMediaKind(url: URL): "audio" | "video" | null {
  return mediaKindOfName(url.pathname);
}

export function isPdfPath(path: string): boolean {
  return extname(path).toLowerCase() === ".pdf";
}

export const TEXT_EXT = [".txt", ".md", ".markdown", ".text"];
export type FileKind = "pdf" | "file" | "audio" | "video";
export function fileKind(name: string): FileKind | null {
  const ext = extname(name).toLowerCase();
  if (ext === ".pdf") return "pdf";
  if (TEXT_EXT.includes(ext)) return "file";
  return mediaKindOfName(name);
}

/** The kind of a link after the CLI looked at it. */
export function kindOfLink(url: URL, x: Pick<Extraction, "mediaType" | "transcriptSource" | "isVideoOnly"> | null): Kind {
  if (isYouTube(url)) return "youtube";
  const direct = directMediaKind(url);
  if (direct) return direct;
  if (isPdfPath(url.pathname) || x?.mediaType === "application/pdf") return "pdf";
  if (x?.transcriptSource === "podcastTranscript" || isPodcastHost(url) || /\.(rss|xml)$|\/feed\/?$/i.test(url.pathname)) return "podcast";
  if (x?.isVideoOnly) return "video";
  return "web";
}

/** Whether a link of this kind is media whose words are in a transcript. */
export function isMediaKind(kind: Kind | null): boolean {
  return kind === "youtube" || kind === "podcast" || kind === "audio" || kind === "video";
}

