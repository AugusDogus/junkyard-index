import {
  createCipheriv,
  createDecipheriv,
  createHash,
  randomBytes,
} from "node:crypto";
import { z } from "zod/v4";
import type { BristolStep } from "./bristol-delivery-receipt";
import { captureBristolDeliveries } from "./bristol-delivery-store";

const maxBytes = 2 * 1024 * 1024;
const maxWire = 4 * 1024 * 1024;
const prefix = "bristol-receipts-v1";
const daySchema = z.iso.date();
const pack = z.strictObject({
  version: z.literal(1),
  day: daySchema,
  entries: z
    .array(z.tuple([z.string().max(240), z.base64()]))
    .min(1)
    .max(1256),
});
const hash = (value: Uint8Array) =>
  createHash("sha256").update(value).digest("hex");
const aad = (day: string) =>
  Buffer.from(JSON.stringify([prefix, daySchema.parse(day)]));

type BackupTransport = {
  create(day: string, ciphertext: Buffer): Promise<void>;
  read(day: string): Promise<Buffer>;
};

// create() must be create-only. A lost acknowledgement or an earlier successful
// backup is resolved by decrypting the independently read object on Vercel.
export async function verifyBristolDeliveryBackup(
  day: string,
  files: ReadonlyMap<string, Uint8Array>,
  key: Uint8Array,
  transport: BackupTransport,
) {
  if (key.byteLength !== 32 || !files.size || files.size > 1256)
    throw Error("Invalid Bristol backup key or object count");
  const authenticatedDay = aad(day);
  let length = 0;
  const entries = [...files]
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([name, bytes]) => {
      length += bytes.length;
      if (
        length > maxBytes ||
        !/^rewrite\/bristol-deliveries\/v1\/[a-f0-9]{64}\/[a-f0-9-]{36}\/(?:plan|[a-f0-9-]{36})\.json$/.test(
          name,
        )
      )
        throw Error(
          "Bristol backup contains an unexpected path or exceeds 2 MiB",
        );
      return [name, Buffer.from(bytes).toString("base64")] as const;
    });
  const raw = Buffer.from(JSON.stringify({ version: 1, day, entries }));
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  cipher.setAAD(authenticatedDay);
  const body = Buffer.concat([cipher.update(raw), cipher.final()]);
  const wire = Buffer.concat([iv, cipher.getAuthTag(), body]);
  try {
    await transport.create(day, wire);
  } catch {
    // The independent read below is authoritative, including after a lost ACK.
  }
  const stored = await transport.read(day);
  const restored = restoreBristolArchive(day, key, stored, hash(raw));
  if (restored.size !== files.size)
    throw Error("Restored Bristol archive has the wrong number of objects");
  for (const [name, bytes] of files) {
    const copy = restored.get(name);
    if (!copy?.equals(bytes))
      throw Error(
        "Restored Bristol archive differs from the verified source bytes",
      );
  }
  return {
    day,
    objects: restored.size,
    bytes: length,
    manifestSha256: hash(raw),
    ciphertextSha256: hash(stored),
  };
}

export async function backupBristolDeliveries(
  day: string,
  steps: readonly BristolStep[],
  sourceToken: string,
  key: Uint8Array,
  destination: BackupTransport,
) {
  const { files } = await captureBristolDeliveries(steps, sourceToken);
  return verifyBristolDeliveryBackup(day, files, key, destination);
}

// A restore uses the private recovery key and the manifest digest retained in the
// signed close receipt. No live source Blob or production workflow is required.
export function restoreBristolArchive(
  day: string,
  key: Uint8Array,
  stored: Buffer,
  manifestSha256: string,
) {
  const authenticatedDay = aad(day);
  if (stored.length < 29 || stored.length > maxWire)
    throw Error("Bristol backup length is outside its envelope bounds");
  const decipher = createDecipheriv("aes-256-gcm", key, stored.subarray(0, 12));
  decipher.setAuthTag(stored.subarray(12, 28));
  decipher.setAAD(authenticatedDay);
  const restored = Buffer.concat([
    decipher.update(stored.subarray(28)),
    decipher.final(),
  ]);

  if (hash(restored) !== manifestSha256)
    throw Error("Bristol restore differs from the verified manifest");
  const snapshot = pack.parse(JSON.parse(restored.toString("utf8")));
  if (snapshot.day !== day)
    throw Error("Bristol archive is for another UTC day");
  const entries = new Map<string, Buffer>();
  let size = 0;
  for (const [name, encoded] of snapshot.entries) {
    const bytes = Buffer.from(encoded, "base64");
    size += bytes.length;
    if (
      entries.has(name) ||
      size > maxBytes ||
      !name.startsWith("rewrite/bristol-deliveries/v1/")
    )
      throw Error("Invalid Bristol archive entry");
    entries.set(name, bytes);
  }
  return entries;
}
