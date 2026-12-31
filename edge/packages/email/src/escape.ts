const SAFE_HREF_PATTERN = /^(?:https?:\/\/|mailto:)/iu;

export function escapeHtml(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

export function safeHref(rawUrl: string): string {
  const trimmed = rawUrl.trim();

  if (!SAFE_HREF_PATTERN.test(trimmed)) return "https://junkyardindex.com";

  return escapeHtml(trimmed);
}

export function safeImageSrc(rawUrl: string | null | undefined): string | null {
  if (!rawUrl) return null;

  const trimmed = rawUrl.trim();

  if (/^https?:\/\//iu.test(trimmed)) {
    return escapeHtml(trimmed);
  }

  return null;
}
