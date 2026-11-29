import { stripInventoryRawText } from "./inventory-html";
import { ProviderFailure, type ProviderBodyFault } from "./provider-failure";

/**
 * What a provider response body is.
 *
 * - document: one complete HTML document. Its grammar is checked, so a body
 *   cut off under gzip (where Content-Length cannot be compared) is caught.
 * - fragment: part of a page, such as an admin-ajax or POST response. Only
 *   Content-Length is checked; the caller checks the rest. It may be empty.
 * - text: JSON, CSV or other non-HTML text, or a body whose completeness the
 *   caller decides itself. Only Content-Length is checked.
 */
export type BodyExpectation = "document" | "fragment" | "text";

/**
 * How the bounded reader checks a body's grammar. `enforce` fails a body that
 * does not meet its expectation as a truncated `ProviderFailure`, and ends the
 * attempt on an oversize body. `log-only` infers the expectation from how the
 * body opens, warns with the source and URL when a document is incomplete,
 * and returns the body unchanged, so a source keeps today's behavior until its
 * own responses show the check holds.
 */
export type BodyCheck =
  | { readonly mode: "enforce"; readonly expect: BodyExpectation }
  | { readonly mode: "log-only" };

/** The body opens as an HTML document: only whitespace, a byte order mark,
 * an XML prolog and comments come before its doctype or html tag. A comment
 * cannot contain "-->", so a failed match backtracks linearly. */
const opensDocument = (text: string) =>
  /^\uFEFF?(?:\s|<!--(?:[^-]|-(?!->))*-->|<\?xml\b[^>]*\?>)*(?:<!doctype\s+html\b|<html\b)/i.test(
    text,
  );

/** False unless `raw` is one HTML document that ends with its closing body
 * and html tags, as a render the origin finished does. Comments and raw-text
 * elements are stripped first, so one cut off inside a comment, script or
 * style is incomplete too. URG IIS's rule, shared by every document source. */
const documentComplete = (raw: string) => {
  let html: string;
  try {
    html = stripInventoryRawText(raw);
  } catch {
    return false;
  }
  return (
    [/<html\b/gi, /<body\b/gi, /<\/body\s*>/gi, /<\/html\s*>/gi].every(
      (p) => [...html.matchAll(p)].length === 1,
    ) && /<\/body\s*>\s*<\/html\s*>\s*$/i.test(html)
  );
};

/** The expectation a log-only check applies to `text`. */
const inferred = (text: string): BodyExpectation =>
  opensDocument(text) ? "document" : "fragment";

const logOnly: BodyCheck = { mode: "log-only" };

export const BodyCheck = {
  enforce: (expect: BodyExpectation): BodyCheck => ({
    mode: "enforce",
    expect,
  }),
  logOnly,
  opensDocument,
  documentComplete,
  inferred,
  /**
   * `text` when it meets `check`'s grammar. An enforced document that does
   * not fails as truncated; a log-only one is returned after a warning.
   */
  verify(
    check: BodyCheck,
    text: string,
    context: string,
    url: string | null,
  ): string | ProviderFailure {
    const expect = check.mode === "enforce" ? check.expect : inferred(text);
    if (expect !== "document" || documentComplete(text)) return text;
    const fault: ProviderBodyFault = {
      kind: "truncated",
      evidence: "unclosed-document",
      receivedBytes: Buffer.byteLength(text),
      closesHtml: /<\/html\s*>/i.test(text),
    };
    if (check.mode === "enforce")
      return new ProviderFailure({ context, fault });
    console.warn(
      `[Ingestion] Log-only body check: ${context} (${url || "no response URL"}) opens an HTML document that is not one complete document (exactly one html and body element, ending in </body></html>) after ${Buffer.byteLength(text)} bytes. It was returned unchanged; an enforced check would fail it as truncated.`,
    );
    return text;
  },
} as const;
