// Renders the Auth email templates in supabase/templates/ (server#13). They
// are Go templates, because Supabase Auth renders the same HTML files when
// the send-auth-email hook is off. Only the few actions those files use are
// supported; anything else throws, so a new action in a template fails the
// tests instead of reaching a recipient:
//   {{- /* comment */ -}}            dropped (the dashes trim the whitespace)
//   {{ .Token }} {{ .Email }} {{ .SiteURL }} {{ .Data.<key> }}
//   {{ with .Data.<key> }} … {{ . }} … {{ end }}   only when the key is a
//                                                   non-empty string
// Values are HTML-escaped in the HTML part and inserted as they are in the
// plain-text part. .Data values that are not strings count as empty (Go
// would print them; the templates only use strings). Trim markers remove
// spaces, tabs and line breaks only, as in Go (not the full-width space).

export interface TemplateData {
  Token: string;
  Email: string;
  SiteURL: string;
  Data: Record<string, unknown>;
}

const ACTION = /\{\{(-?)\s*([\s\S]*?)\s*(-?)\}\}/g;

function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
}

const PATH = /^(\.|\.Token|\.Email|\.SiteURL|\.Data\.[A-Za-z_][A-Za-z0-9_]*)$/;

function checkPath(path: string): void {
  if (!PATH.test(path)) throw new Error(`unsupported template action: ${path}`);
}

const trimStart = (s: string) => s.replace(/^[ \t\r\n]+/, "");
const trimEnd = (s: string) => s.replace(/[ \t\r\n]+$/, "");

function lookup(path: string, data: TemplateData, dot: string | null): string | undefined {
  if (path === ".") {
    if (dot === null) throw new Error("{{ . }} outside {{ with }}");
    return dot;
  }
  if (path === ".Token") return data.Token;
  if (path === ".Email") return data.Email;
  if (path === ".SiteURL") return data.SiteURL;
  const m = /^\.Data\.([A-Za-z_][A-Za-z0-9_]*)$/.exec(path);
  if (m) {
    const value = data.Data[m[1]];
    return typeof value === "string" ? value : undefined;
  }
  throw new Error(`unsupported template action: ${path}`);
}

export function render(source: string, data: TemplateData, html: boolean): string {
  let out = "";
  // One frame per open {{ with }}: whether its body is shown, and its dot.
  const stack: { show: boolean; dot: string | null }[] = [{ show: true, dot: null }];
  let last = 0;
  let trimNext = false;
  for (const match of source.matchAll(ACTION)) {
    const [whole, trimBefore, body, trimAfter] = match;
    let text = source.slice(last, match.index);
    if (trimNext) text = trimStart(text);
    if (trimBefore) text = trimEnd(text);
    const top = stack[stack.length - 1];
    if (top.show) out += text;
    last = match.index! + whole.length;
    trimNext = trimAfter === "-";

    if (body.startsWith("/*")) {
      if (!body.endsWith("*/")) throw new Error("unclosed template comment");
      continue;
    }
    const withMatch = /^with\s+(\S+)$/.exec(body);
    if (withMatch) {
      checkPath(withMatch[1]);
      const value = top.show ? lookup(withMatch[1], data, top.dot) : undefined;
      stack.push({ show: top.show && !!value, dot: value ?? null });
      continue;
    }
    if (body === "end") {
      if (stack.length === 1) throw new Error("{{ end }} without {{ with }}");
      stack.pop();
      continue;
    }
    checkPath(body);
    if (!top.show) continue;
    const value = lookup(body, data, top.dot) ?? "";
    out += html ? escapeHtml(value) : value;
  }
  if (stack.length !== 1) throw new Error("{{ with }} without {{ end }}");
  let rest = source.slice(last);
  if (trimNext) rest = trimStart(rest);
  return out + rest;
}
