import { Parser } from "htmlparser2";
import type { PageBody } from "./public.ts";

const IGNORED_TEXT_TAGS = new Set(["script", "style", "noscript", "template"]);
const STRING_CHUNK_CHARS = 64 * 1024;

export interface HtmlStreamHandlers {
  readonly onOpenTag?:
    | ((tag: string, attribs: Readonly<Record<string, string>>) => void)
    | undefined;
  readonly onText?: ((text: string) => void) | undefined;
  readonly onCloseTag?: ((tag: string, isImplied: boolean) => void) | undefined;
}

export interface ParseHtmlStreamOptions {
  /** Skip tags and text inside `<script>`, `<style>`, `<noscript>`, and `<template>`. Defaults to `true`. */
  readonly skipIgnoredTags?: boolean | undefined;
}

/**
 * Detaches a small extracted substring from a larger HTML chunk buffer so
 * JavaScriptCore sliced strings never retain multi-megabyte response chunks.
 */
export function detachHtmlString(value: string): string {
  return value.length === 0 ? "" : Buffer.from(value, "utf8").toString("utf8");
}

/**
 * Streams an HTML `PageBody` through `htmlparser2` chunk by chunk without
 * constructing a DOM tree or materializing a full-document string when the
 * transport provides a response stream.
 */
export async function parseHtmlStream(
  body: PageBody,
  handlers: HtmlStreamHandlers,
  options?: ParseHtmlStreamOptions,
): Promise<number> {
  const skipIgnored = options?.skipIgnoredTags !== false;
  let ignoredDepth = 0;

  const parser = new Parser({
    onopentag(name, attribs) {
      const tag = name.toLowerCase();

      if (skipIgnored && IGNORED_TEXT_TAGS.has(tag)) {
        ignoredDepth += 1;

        return;
      }

      if (ignoredDepth > 0) return;

      handlers.onOpenTag?.(tag, attribs);
    },

    ontext(chunk) {
      if (ignoredDepth > 0) return;

      // WHATWG HTML5 13.2.5.7 treats empty end tags (`</>`) as bogus comments
      // that emit no text; htmlparser2 emits leading `</>` verbatim in `ontext`.
      const text = chunk.startsWith("</>") ? chunk.slice(3) : chunk;

      if (text.length > 0) handlers.onText?.(text);
    },

    onclosetag(name, isImplied) {
      const tag = name.toLowerCase();

      if (skipIgnored && IGNORED_TEXT_TAGS.has(tag)) {
        ignoredDepth = Math.max(0, ignoredDepth - 1);

        return;
      }

      if (ignoredDepth > 0) return;

      handlers.onCloseTag?.(tag, isImplied);
    },
  });

  if (body.stream !== undefined) {
    const bytes = await body.stream.forEachTextChunk((chunk) => {
      parser.write(chunk);
    });

    parser.end();

    return bytes;
  }

  for (let offset = 0; offset < body.body.length; offset += STRING_CHUNK_CHARS) {
    parser.write(body.body.slice(offset, offset + STRING_CHUNK_CHARS));
  }

  parser.end();

  return body.bytes;
}
