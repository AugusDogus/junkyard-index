import { isDeepStrictEqual } from "node:util";
import { writeFile } from "node:fs/promises";
import { z } from "zod";
import {
  emailContent,
  emailSemantics,
  revision,
  sample,
  sha256,
} from "./alert-inbox-evidence";

const golden = z
  .object({
    version: z.literal(1),
    reference: z.literal(revision),
    rawSha256: z.string(),
    projectionSha256: z.string(),
    cases: z.array(
      z
        .object({ groupId: z.string(), messages: z.array(z.unknown()) })
        .strict(),
    ),
  })
  .strict();

const messagesSchema = z.array(
  z.discriminatedUnion("channel", [
    z
      .object({
        channel: z.literal("email"),
        groupId: z.string(),
        message: emailContent,
      })
      .strict(),
    z
      .object({
        channel: z.literal("discord"),
        groupId: z.string(),
        searchId: z.string(),
        message: z
          .object({
            embeds: z.array(z.unknown()),
            nonce: z.string(),
            enforce_nonce: z.literal(true),
          })
          .strict(),
      })
      .strict(),
  ]),
);

async function judge() {
  // The Worker lives in a separate workspace with its own compiler and lockfile.
  const candidate = new URL(
    "../../edge/apps/hosted/cloud/src/alert-inbox/render.ts",
    import.meta.url,
  );
  const {
    decodeRenderAlert,
    renderInbox,
  }: {
    decodeRenderAlert(raw: string): unknown;
    renderInbox(
      channel: "email" | "discord",
      intents: { id: string; payload: unknown }[],
      hidden: readonly string[],
      groupId: string,
    ): unknown;
  } = await import(candidate.href);
  const [input, expected, output] = process.argv.slice(2);
  if (!input || !expected || !output)
    throw Error(
      "Pass redacted projection, legacy capture and unused result path.",
    );
  const bytes = await Bun.file(input).bytes();
  const fixture = sample.parse(JSON.parse(new TextDecoder().decode(bytes)));
  const goldenBytes = await Bun.file(expected).bytes();
  const gold = golden.parse(JSON.parse(new TextDecoder().decode(goldenBytes)));
  if (
    sha256(bytes) !== gold.projectionSha256 ||
    gold.rawSha256 !== fixture.rawSha256 ||
    gold.cases.length !== fixture.cases.length
  )
    throw Error("Legacy capture provenance differs.");
  let email = 0,
    discord = 0,
    mismatches = 0,
    emptyGroups = 0;
  const mismatchedGroups = [];
  for (const [index, entry] of fixture.cases.entries()) {
    const oracle = gold.cases[index];
    if (!oracle || oracle.groupId !== entry.groupId)
      throw Error("Legacy capture group order differs.");
    const rendered = messagesSchema.parse(
      renderInbox(
        entry.channel,
        entry.intents.map((i) => ({
          id: i.id,
          payload: decodeRenderAlert(JSON.stringify(i.payload)),
        })),
        entry.hiddenSources,
        entry.groupId,
      ),
    );
    if (!entry.intents.length) emptyGroups++;
    const messages = rendered.map((row) => {
      if (row.channel === "discord") {
        discord++;
        return row;
      }
      email++;
      return {
        ...row,
        message: emailSemantics(emailContent.parse(row.message)),
      };
    });
    // Discord optional embed fields are omitted by its JSON transport.
    const serialized: unknown = JSON.parse(JSON.stringify(messages));
    if (!isDeepStrictEqual(serialized, oracle.messages)) {
      mismatches++;
      mismatchedGroups.push(entry.groupId);
    }
  }
  if (!email || !discord || emptyGroups !== 2)
    throw Error("Fixture lacks channel or suppression coverage.");
  const result = {
    version: 1,
    reference: revision,
    rawSha256: fixture.rawSha256,
    projectionSha256: gold.projectionSha256,
    legacyCaptureSha256: sha256(goldenBytes),
    originalMatches: fixture.sourceMatches,
    originalPreviews: fixture.sourcePreviews,
    cases: fixture.cases.length,
    email,
    discord,
    emptyGroups,
    mismatches,
    mismatchedGroups,
    realSends: 0,
  };
  await writeFile(output, JSON.stringify(result), { mode: 0o600, flag: "wx" });
  console.log(JSON.stringify(result));
  if (mismatches) process.exitCode = 1;
}

await judge().catch(() => {
  console.error(
    "Alert parity evaluation failed. Check both input digests, schemas and unused output path.",
  );
  process.exitCode = 1;
});
