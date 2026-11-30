import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import { Effect, Redacted, Schema } from "effect";
import { publishCapture } from "../private-capture.ts";
import { Snapshot, safely, generation, failed } from "./snapshot.ts";

const Archive = Schema.Struct({
  version: Schema.Literal(1),
  iv: Schema.String,
  tag: Schema.String,
  ciphertext: Schema.String,
});

const Payload = Schema.Struct({ generation: Schema.String, snapshot: Snapshot });

const keyBytes = (key: Redacted.Redacted<string>) => {
  if (!/^[0-9a-f]{64}$/iu.test(Redacted.value(key)))
    throw failed("Supply a privately stored 256-bit hex AUTH_ARCHIVE_KEY.");

  return Buffer.from(Redacted.value(key), "hex");
};

export const saveArchive = (output: string, snapshot: Snapshot, key: Redacted.Redacted<string>) =>
  safely(() => {
    const iv = randomBytes(12);
    const cipher = createCipheriv("aes-256-gcm", keyBytes(key), iv);
    const payload = JSON.stringify({ generation: generation(snapshot), snapshot });
    const encrypted = Buffer.concat([cipher.update(payload, "utf8"), cipher.final()]);

    return JSON.stringify({
      version: 1,
      iv: iv.toString("base64"),
      tag: cipher.getAuthTag().toString("base64"),
      ciphertext: encrypted.toString("base64"),
    });
  }, "Could not encrypt the auth capture. Check the private archive key.").pipe(
    Effect.flatMap((body) => publishCapture(output, body)),
  );

export const openArchive = (path: string, key: Redacted.Redacted<string>) =>
  Effect.tryPromise({
    try: () => Bun.file(path).text(),
    catch: () => failed("Cannot read the encrypted auth capture."),
  }).pipe(
    Effect.flatMap((text) =>
      safely(() => {
        const archive = Schema.decodeUnknownSync(Schema.fromJsonString(Archive))(text);

        const cipher = createDecipheriv(
          "aes-256-gcm",
          keyBytes(key),
          Buffer.from(archive.iv, "base64"),
        );

        cipher.setAuthTag(Buffer.from(archive.tag, "base64"));

        const decoded = Buffer.concat([
          cipher.update(Buffer.from(archive.ciphertext, "base64")),
          cipher.final(),
        ]).toString("utf8");

        const payload = Schema.decodeUnknownSync(Schema.fromJsonString(Payload))(decoded);

        if (payload.generation !== generation(payload.snapshot))
          throw failed("Auth generation differs from its archive.");

        return payload.snapshot;
      }, "Auth archive verification failed. Check the private key and restore the original capture."),
    ),
  );
