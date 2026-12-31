const SAFE_HREF_PATTERN = /^(?:https?:\/\/|mailto:)/iu;
const SAFE_DATA_IMAGE_PATTERN = /^data:image\/(?:png|jpeg|jpg|webp|gif);base64,[A-Za-z0-9+/=]+$/u;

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

  if (/^https?:\/\//iu.test(trimmed) || SAFE_DATA_IMAGE_PATTERN.test(trimmed)) {
    return escapeHtml(trimmed);
  }

  return null;
}
