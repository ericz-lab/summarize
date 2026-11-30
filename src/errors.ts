// Errors travel to the page as codes; the page says them in Chinese or English (app.ts).
export const ERROR_CODES = [
  "no_input", "both_inputs", "bad_url", "url_scheme", "private_address", "dns_failed",
  "file_type", "file_too_large", "bad_options", "not_found", "busy",
  "cli_missing", "cli_failed", "cli_timeout", "extract_empty", "pdf_needs_uv",
  "needs_ytdlp", "needs_ffmpeg", "media_download_failed", "media_too_large",
  "speech_unavailable", "speech_failed", "model_failed", "timeout", "interrupted", "internal",
] as const;
export type ErrorCode = (typeof ERROR_CODES)[number];

const STATUS: Partial<Record<ErrorCode, number>> = {
  not_found: 404, busy: 409, file_too_large: 413, file_type: 415, internal: 500,
};

export class AppError extends Error {
  constructor(public code: ErrorCode, public detail = "") {
    super(detail ? `${code}: ${detail}` : code);
  }
  get status() { return STATUS[this.code] ?? 400; }
}

export function errorResponse(e: unknown): Response {
  if (e instanceof AppError) return Response.json({ ok: false, error: e.code, detail: e.detail || undefined }, { status: e.status });
  console.error(e);
  return Response.json({ ok: false, error: "internal" }, { status: 500 });
}

/** The code of any thrown value, for storing on an item. */
export function codeOf(e: unknown): { code: ErrorCode; detail: string } {
  if (e instanceof AppError) return { code: e.code, detail: e.detail };
  return { code: "internal", detail: String((e as Error)?.message ?? e).slice(0, 500) };
}
