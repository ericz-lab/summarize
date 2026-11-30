// Pure helpers used by both the server and the page (no Bun or DOM APIs here).

export function isYouTube(url: URL): boolean {
  const h = url.hostname.toLowerCase().replace(/^www\.|^m\.|^music\./, "");
  return h === "youtube.com" || h === "youtu.be" || h === "youtube-nocookie.com";
}

const MEDIA_EXT = /\.(mp3|m4a|wav|flac|aac|ogg|opus|aiff|wma|mp4|mov|m4v|mkv|webm|mpeg|mpg|avi|wmv|flv)$/i;

/** "1:02:03" or "4:05" to seconds; null when it is not a timestamp. */
export function parseClock(text: string): number | null {
  const m = text.match(/^(?:(\d{1,2}):)?(\d{1,2}):(\d{2})$/);
  if (!m) return null;
  const [h, mm, ss] = [Number(m[1] ?? 0), Number(m[2]), Number(m[3])];
  if (ss > 59 || (m[1] !== undefined && mm > 59)) return null;
  return h * 3600 + mm * 60 + ss;
}

/** A link that opens the source at `seconds`, or null when the source has no such link. */
export function timeLink(source: { url: string | null; mediaHref?: string | null }, seconds: number): string | null {
  const s = Math.max(0, Math.floor(seconds));
  if (source.mediaHref) return `${source.mediaHref}#t=${s}`;
  if (!source.url) return null;
  let u: URL;
  try { u = new URL(source.url); } catch { return null; }
  if (u.protocol !== "https:" && u.protocol !== "http:") return null;
  if (isYouTube(u)) {
    if (u.hostname === "youtu.be") u = new URL(`https://www.youtube.com/watch?v=${encodeURIComponent(u.pathname.slice(1))}`);
    u.searchParams.set("t", `${s}s`);
    return u.toString();
  }
  if (MEDIA_EXT.test(u.pathname)) { u.hash = `t=${s}`; return u.toString(); }
  return null;
}
