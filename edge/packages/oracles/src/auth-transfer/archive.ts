import { Effect, Redacted, Schema } from "effect";
import { Snapshot, safely, generation, failed } from "./snapshot.ts";
import { sealTransfer, unsealTransfer } from "./sealed.ts";

const Payload = Schema.Struct({ generation: Schema.String, snapshot: Snapshot });

export const saveArchive = (output: string, snapshot: Snapshot, key: Redacted.Redacted<string>) =>
  sealTransfer(output, JSON.stringify({ generation: generation(snapshot), snapshot }), key);

export const openArchive = (path: string, key: Redacted.Redacted<string>) =>
  unsealTransfer(path, key).pipe(
    Effect.flatMap((text) =>
      safely(() => {
        const payload = Schema.decodeUnknownSync(Schema.fromJsonString(Payload))(text);

        if (payload.generation !== generation(payload.snapshot))
          throw failed("Auth generation differs from its archive.");

        return payload.snapshot;
      }, "Invalid auth generation in archive."),
    ),
  );
