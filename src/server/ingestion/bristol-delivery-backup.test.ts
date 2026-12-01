import { expect, test } from "bun:test";
import { randomBytes, randomUUID } from "node:crypto";
import {
  verifyBristolDeliveryBackup,
  restoreBristolArchive,
} from "./bristol-delivery-backup";
const day = "2026-12-02",
  key = randomBytes(32);
const name =
  "rewrite/bristol-deliveries/v1/" +
  "a".repeat(64) +
  "/" +
  randomUUID() +
  "/plan.json";
const files = new Map([[name, Buffer.from('{"kind":"plan","batches":[]}')]]);

test("verifies an immutable ciphertext backup byte for byte, including a lost write acknowledgement", async () => {
  let retained: Buffer | undefined;
  const remote = {
    async create(_: string, b: Buffer) {
      retained ??= Buffer.from(b);
      throw Error("Lost acknowledgement");
    },
    async read() {
      if (!retained) throw Error("Missing backup");
      return Buffer.from(retained);
    },
  };
  const first = await verifyBristolDeliveryBackup(day, files, key, remote);
  expect(first).toMatchObject({ day, objects: 1, bytes: 28 });
  expect(await verifyBristolDeliveryBackup(day, files, key, remote)).toEqual(
    first,
  );
  expect(retained?.includes(Buffer.from("kind"))).toBe(false);
  await expect(
    verifyBristolDeliveryBackup(
      day,
      new Map([[name, Buffer.from("changed")]]),
      key,
      remote,
    ),
  ).rejects.toThrow();
  await expect(
    verifyBristolDeliveryBackup(day, files, randomBytes(32), remote),
  ).rejects.toThrow();
  await expect(
    verifyBristolDeliveryBackup("2026-12-03", files, key, remote),
  ).rejects.toThrow();
  if (!retained) throw Error("Missing fixture backup");
  expect(
    restoreBristolArchive(day, key, retained, first.manifestSha256),
  ).toEqual(files);
  expect(() =>
    restoreBristolArchive(
      day,
      key,
      retained ?? Buffer.alloc(0),
      "a".repeat(64),
    ),
  ).toThrow();
  retained.writeUInt8(retained.readUInt8(14) ^ 255, 14);
  await expect(
    verifyBristolDeliveryBackup(day, files, key, remote),
  ).rejects.toThrow();
});

test("cannot certify missing, oversized, foreign or unsafe source archives", async () => {
  const remote = {
    async create() {
      throw Error("unavailable");
    },
    async read() {
      throw Error("missing");
    },
  };
  for (const rows of [
    files,
    new Map(),
    new Map([["other", Buffer.from("foreign")]]),
    new Map([[name, Buffer.alloc(2 * 1024 * 1024 + 1)]]),
  ])
    await expect(
      verifyBristolDeliveryBackup(day, rows, key, remote),
    ).rejects.toThrow();
});
