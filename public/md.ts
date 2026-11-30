// A small Markdown renderer for text the app did not write: extracted pages are untrusted content
// from the web, summaries are model output. Every literal goes through esc(); no raw HTML is ever
// passed through; only http(s) links become clickable, open in a new tab and carry
// rel="noopener noreferrer"; images are shown as their alt text (nothing is loaded from the page).
import { parseClock } from "../src/shared.ts";

export type RenderOptions = {
  /** href for a timestamp like [4:05], or null to show it as plain text. */
  time?: (seconds: number) => string | null;
  /** Keep single line breaks (transcripts, plain text) instead of joining lines. */
  breaks?: boolean;
};

export function esc(s: string): string {
  return s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);
}

export function safeHref(raw: string): string | null {
  let url: URL;
  try { url = new URL(raw.trim()); } catch { return null; }
  return url.protocol === "http:" || url.protocol === "https:" ? url.toString() : null;
}

const link = (href: string, inner: string, cls = "") =>
  `<a${cls ? ` class="${cls}"` : ""} href="${esc(href)}" target="_blank" rel="noopener noreferrer">${inner}</a>`;

type Rule = { re: RegExp; render: (m: RegExpExecArray, o: RenderOptions, depth: number) => string };

const RULES: Rule[] = [
  { re: /`([^`\n]+)`/, render: (m) => `<code>${esc(m[1])}</code>` },
  { re: /!\[([^\]\n]*)\]\(([^()\s]*(?:\([^()\s]*\)[^()\s]*)*)(?:\s+"[^"]*")?\)/, render: (m) => (m[1] ? `<span class="img-alt">${esc(m[1])}</span>` : "") },
  {
    re: /\[([^\]\n]+)\]\(([^()\s]*(?:\([^()\s]*\)[^()\s]*)*)(?:\s+"[^"]*")?\)/,
    render: (m, o, d) => {
      const href = safeHref(m[2]);
      const inner = inline(m[1], { ...o, noLinks: true } as any, d + 1);
      return href ? link(href, inner) : inner;
    },
  },
  {
    re: /\[((?:\d{1,2}:)?\d{1,2}:\d{2})\]/,
    render: (m, o) => {
      const s = parseClock(m[1]);
      const href = s != null && o.time ? o.time(s) : null;
      return href ? link(href, esc(m[1]), "ts") : `<span class="ts">${esc(m[1])}</span>`;
    },
  },
  {
    re: /\bhttps?:\/\/[^\s<>"'`]+[^\s<>"'`.,;:!?)\]}]/,
    render: (m, o: any) => {
      const href = safeHref(m[0]);
      return href && !o.noLinks ? link(href, esc(m[0])) : esc(m[0]);
    },
  },
  { re: /\*\*(?=\S)([\s\S]+?)(?<=\S)\*\*|__(?=\S)([\s\S]+?)(?<=\S)__/, render: (m, o, d) => `<strong>${inline(m[1] ?? m[2], o, d + 1)}</strong>` },
  { re: /(?<![\w*])\*(?=\S)([^*\n]+?)(?<=\S)\*(?![\w*])|(?<![\w_])_(?=\S)([^_\n]+?)(?<=\S)_(?![\w_])/, render: (m, o, d) => `<em>${inline(m[1] ?? m[2], o, d + 1)}</em>` },
  { re: /~~(?=\S)([^~\n]+?)(?<=\S)~~/, render: (m, o, d) => `<del>${inline(m[1], o, d + 1)}</del>` },
];

/** Inline Markdown: the earliest rule that matches wins; everything between is escaped text. */
export function inline(text: string, o: RenderOptions = {}, depth = 0): string {
  if (depth > 6) return esc(text);
  let out = "";
  let rest = text;
  while (rest) {
    let best: { m: RegExpExecArray; rule: Rule } | null = null;
    for (const rule of RULES) {
      const m = rule.re.exec(rest);
      if (m && (!best || m.index < best.m.index)) best = { m, rule };
    }
    if (!best) { out += esc(rest); break; }
    out += esc(rest.slice(0, best.m.index));
    out += best.rule.render(best.m, o, depth);
    rest = rest.slice(best.m.index + best.m[0].length);
  }
  return out;
}

const LIST = /^(\s*)([-*+]|\d{1,9}[.)])\s+(.*)$/;
const HR = /^\s{0,3}([-*_])(\s*\1){2,}\s*$/;
const TABLE_SEP = /^\s*\|?\s*:?-{2,}:?\s*(\|\s*:?-{2,}:?\s*)*\|?\s*$/;

function cells(line: string): string[] {
  return line.trim().replace(/^\||\|$/g, "").split("|").map((c) => c.trim());
}

/** Block Markdown: headings, paragraphs, lists, quotes, code, tables, rules. */
export function render(md: string, o: RenderOptions = {}): string {
  const lines = md.replace(/\r\n?/g, "\n").split("\n");
  const out: string[] = [];
  let i = 0;
  const para: string[] = [];
  const flush = () => {
    if (!para.length) return;
    out.push(`<p>${para.map((l) => inline(l.trim(), o)).join(o.breaks ? "<br>" : " ")}</p>`);
    para.length = 0;
  };
  while (i < lines.length) {
    const line = lines[i];
    const fence = line.match(/^\s*(```|~~~)(.*)$/);
    if (fence) {
      flush();
      const body: string[] = [];
      i++;
      while (i < lines.length && !lines[i].trim().startsWith(fence[1])) body.push(lines[i++]);
      i++;
      out.push(`<pre><code>${esc(body.join("\n"))}</code></pre>`);
      continue;
    }
    if (!line.trim()) { flush(); i++; continue; }
    const h = line.match(/^\s{0,3}(#{1,6})\s+(.*?)\s*#*\s*$/);
    if (h) { flush(); const n = Math.min(6, h[1].length + 1); out.push(`<h${n}>${inline(h[2], o)}</h${n}>`); i++; continue; }
    if (HR.test(line) && !para.length) { flush(); out.push("<hr>"); i++; continue; }
    if (/^\s*>/.test(line)) {
      flush();
      const body: string[] = [];
      while (i < lines.length && /^\s*>/.test(lines[i])) body.push(lines[i++].replace(/^\s*>\s?/, ""));
      out.push(`<blockquote>${render(body.join("\n"), o)}</blockquote>`);
      continue;
    }
    if (line.includes("|") && i + 1 < lines.length && TABLE_SEP.test(lines[i + 1]) && lines[i + 1].includes("-")) {
      flush();
      const head = cells(line);
      i += 2;
      const rows: string[][] = [];
      while (i < lines.length && lines[i].includes("|") && lines[i].trim()) rows.push(cells(lines[i++]));
      out.push(`<div class="table"><table><thead><tr>${head.map((c) => `<th>${inline(c, o)}</th>`).join("")}</tr></thead><tbody>${rows
        .map((r) => `<tr>${head.map((_, k) => `<td>${inline(r[k] ?? "", o)}</td>`).join("")}</tr>`).join("")}</tbody></table></div>`);
      continue;
    }
    if (LIST.test(line)) {
      flush();
      const block: string[] = [];
      while (i < lines.length && (LIST.test(lines[i]) || (/^\s{2,}\S/.test(lines[i]) && block.length))) block.push(lines[i++]);
      out.push(list(block, o));
      continue;
    }
    para.push(line);
    i++;
  }
  flush();
  return out.join("\n");
}

function list(block: string[], o: RenderOptions): string {
  type Node = { ordered: boolean; items: { text: string[]; children: string[] }[] };
  const first = block[0].match(LIST)!;
  const base = first[1].length;
  const node: Node = { ordered: /\d/.test(first[2]), items: [] };
  for (const l of block) {
    const m = l.match(LIST);
    if (m && m[1].length <= base + 1) node.items.push({ text: [m[3]], children: [] });
    else if (node.items.length) {
      const last = node.items[node.items.length - 1];
      if (m || last.children.length) last.children.push(l);
      else last.text.push(l.trim());
    }
  }
  const tag = node.ordered ? "ol" : "ul";
  return `<${tag}>${node.items.map((it) => `<li>${it.text.map((t) => inline(t, o)).join(" ")}${it.children.length ? list(it.children, o) : ""}</li>`).join("")}</${tag}>`;
}
