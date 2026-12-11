import { createHash } from "node:crypto";
import { Parser } from "htmlparser2";
import { z } from "zod";
import { INGESTION_SOURCES } from "../../src/lib/ingestion-source";

export const revision = "564e6ffc2515cf14820ade8c9c727e0bf88ec004";
export const sha256 = (bytes: Uint8Array) =>
  createHash("sha256").update(bytes).digest("hex");
const hex = z.string().regex(/^[a-f0-9]{64}$/u);
const id = z
  .string()
  .regex(/^search-(email|discord)-(group-[0-9]+|single)-[0-9]+$/u);

export const sample = z
  .object({
    version: z.literal(1),
    reference: z.literal(revision),
    rawSha256: hex,
    sourceMatches: z.number().int().positive(),
    sourcePreviews: z.number().int().positive(),
    cases: z
      .array(
        z
          .object({
            channel: z.enum(["email", "discord"]),
            groupId: z
              .string()
              .regex(/^(email|discord)-(group-[0-9]+|single|empty)$/u),
            hiddenSources: z.array(z.enum(INGESTION_SOURCES)),
            intents: z.array(
              z
                .object({
                  id: z.string().regex(/^intent-[0-9]{5}$/u),
                  payload: z.object({ searchId: id }).passthrough(),
                })
                .strict(),
            ),
          })
          .strict(),
      )
      .min(1),
  })
  .strict();

const clean = (t: string) =>
  t
    .replace(/[\u200b-\u200f\ufeff]/gu, "")
    .replace(/\s+/gu, " ")
    .trim();
const boundaries = new Set(["h1", "h2", "p", "tr", "td", "hr", "div", "main"]);

// Rendering libraries may choose different layout tables, inline CSS and
// line wrapping. Compare ordered reading content and actionable elements.
function contents(html: string) {
  let body = false,
    previewDepth = 0,
    preview = "",
    visible = "",
    active = "";
  const anchors: { label: string; href: string }[] = [],
    headings: string[] = [];
  const images: { src: string; alt: string; width: string; height: string }[] =
    [];
  let token = "";
  const parser = new Parser({
    onopentag(name, attrs) {
      if (name === "body") body = true;
      if (!body) return;
      if (previewDepth > 0 || attrs["data-skip-in-text"] === "true") {
        previewDepth++;
        return;
      }
      if (boundaries.has(name)) visible += " ";
      if (name === "a") {
        active = "a";
        token = "";
        anchors.push({ label: "", href: attrs.href ?? "" });
      }
      if (name === "h1" || name === "h2") {
        active = name;
        token = "";
      }
      if (name === "img")
        images.push({
          src: attrs.src ?? "",
          alt: attrs.alt ?? "",
          width: attrs.width ?? "",
          height: attrs.height ?? "",
        });
    },
    ontext(text) {
      if (!body) return;
      if (previewDepth) {
        preview += text;
        return;
      }
      visible += text;
      if (active) token += text;
    },
    onclosetag(name) {
      if (!body) return;
      if (previewDepth) {
        previewDepth--;
        return;
      }
      if (name === active) {
        if (name === "a") {
          const a = anchors.at(-1);
          if (a) a.label = clean(token);
        } else headings.push(clean(token));
        active = "";
        token = "";
      }
      if (boundaries.has(name)) visible += " ";
      if (name === "body") body = false;
    },
  });
  parser.end(html);

  return {
    preview: clean(preview),
    visible: clean(visible),
    headings,
    anchors,
    images,
  };
}

export const emailContent = z
  .object({
    subject: z.string(),
    html: z.string(),
    text: z.string(),
    headers: z
      .object({
        "List-Unsubscribe": z.string(),
        "List-Unsubscribe-Post": z.literal("List-Unsubscribe=One-Click"),
      })
      .strict(),
  })
  .strict();

export function emailSemantics(msg: z.infer<typeof emailContent>) {
  return {
    subject: msg.subject,
    body: contents(msg.html),
    text: clean(msg.text),
    headers: msg.headers,
  };
}
