import { createHash } from "node:crypto";
import { filename } from "./receipt";

export const sha256 = (value: Uint8Array | string) =>
  createHash("sha256").update(value).digest("hex");

export type ReceiptStorage = {
  reserve: (key: string, digest: string) => Promise<boolean>;
  state: (key: string) => Promise<string | null>;
  states: (keys: readonly string[]) => Promise<readonly (string | null)[]>;
  commit: (key: string, digest: string) => Promise<boolean>;
  create: (key: string, bytes: Uint8Array<ArrayBuffer>) => Promise<void>;
  read: (key: string) => Promise<Uint8Array<ArrayBuffer> | null>;
};

export async function readReceipt(storage: ReceiptStorage, key: string) {
  const state = await storage.state(key);
  if (state === null) return null;
  if (!state.startsWith("stored:")) throw Error("Receipt upload is incomplete");
  const bytes = await storage.read(key);
  if (!bytes || state !== "stored:" + sha256(bytes))
    throw Error("Receipt digest does not match its reservation");
  return bytes;
}

export async function createReceipt(
  storage: ReceiptStorage,
  key: string,
  bytes: Uint8Array<ArrayBuffer>,
) {
  const hash = sha256(bytes);
  const first = await storage.reserve(key, hash);
  if (!first) {
    const state = await storage.state(key);
    if (state?.startsWith("stored:")) {
      await readReceipt(storage, key);
      return 412;
    }
    if (state !== "pending:" + hash)
      throw Error("Another receipt upload is still pending");
  }
  // A retry may find the original immutable upload after a lost acknowledgement.
  let saved = first ? null : await storage.read(key);
  if (!saved) {
    try {
      await storage.create(key, bytes);
    } catch (error) {
      saved = await storage.read(key);
      if (!saved) throw error;
    }
  }
  saved ??= await storage.read(key);
  if (!saved || sha256(saved) !== hash)
    throw Error("Immutable receipt readback failed");
  if (!(await storage.commit(key, hash)))
    throw Error("Receipt reservation could not be finalized");
  return first ? 201 : 412;
}

export async function verifiesHours(
  storage: ReceiptStorage,
  series: "buyer" | "ssr",
  digests: readonly string[],
) {
  const keys = digests.map((_, index) => filename({ kind: series, index }));
  const states = await storage.states(keys);
  return (
    states.length === 48 &&
    states.every((value, index) => value === "stored:" + digests[index])
  );
}
