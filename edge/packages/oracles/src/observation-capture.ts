import { join } from "node:path";
import { evaluateBuyer, validateBuyer } from "./boat-window-buyer.ts";
import { evaluateSsr, validateSsr } from "./boat-ssr.ts";
import { EXPIRES, HOUR_MS, WINDOW_END, WINDOW_START } from "./hourly-shadow-inputs.ts";
import { CaptureFailed } from "./private-capture.ts";
import { readPrivate, requirePrivateDirectory, writeImmutable } from "./observation-files.ts";
import {
  decodeReceipt,
  digest,
  receiptKey,
  sizeLimit,
  slotName,
  transport,
  type Stream,
} from "./observation-transport.ts";

type Client = ReturnType<typeof transport>;

function localSlot(stream: Stream, index: number) {
  return stream + "-" + slotName(index);
}

function validate(stream: Stream, index: number, bytes: Buffer, receivedAt: number) {
  const value = decodeReceipt(bytes);

  if (stream === "ssr") return validateSsr(value, index);
  const buyer = validateBuyer(value, index);

  // The three services can differ slightly in wall clock. A future hour cannot be observed.
  const latest = Math.max(
    Date.parse(buyer.redis.capturedAt),
    Date.parse(buyer.logs.capturedAt),
    buyer.source.capturedAt,
  );

  if (latest > receivedAt + 60000)
    throw new CaptureFailed({ message: "Buyer source timestamp is ahead of the collector." });

  return buyer;
}

async function captureSlot(
  directory: string,
  stream: Stream,
  index: number,
  client: Client,
  clock: () => number,
) {
  const slot = localSlot(stream, index);
  const key = receiptKey(stream, index);
  const cap = sizeLimit(stream);
  const staged = await readPrivate(join(directory, slot + ".json"), cap);
  const proof = await readPrivate(join(directory, slot + ".verified"), 64);
  const stored = await client.get(key, cap);

  if (proof && (!stored || digest(stored) !== proof.toString("ascii")))
    throw new CaptureFailed({ message: "Previously verified receipt is missing or has changed." });

  if (staged && stored && !staged.equals(stored))
    throw new CaptureFailed({ message: "Local and durable observations differ." });

  // Never spend a source admission when this VM or the sink already has the hour.
  const bytes = stored ?? staged ?? (await client.source(stream, index));
  validate(stream, index, bytes, clock());
  await writeImmutable(directory, slot + ".json", bytes);

  if (!stored) await client.commit(key, bytes, cap);
  await writeImmutable(directory, slot + ".verified", Buffer.from(digest(bytes)));
}

async function manifest(directory: string, stream: Stream) {
  const hashes: string[] = [];

  for (let index = 0; index < 48; index++) {
    const slot = localSlot(stream, index);
    const proof = await readPrivate(join(directory, slot + ".verified"), 64);
    const body = await readPrivate(join(directory, slot + ".json"), sizeLimit(stream));

    if (!proof || !body || proof.toString() !== digest(body))
      throw new CaptureFailed({ message: "Missing or corrupt local hour " + slot + "." });
    hashes.push(proof.toString());
  }

  return Buffer.from(
    JSON.stringify({
      version: 1,
      windowStart: WINDOW_START,
      kind: stream,
      hourSha256: hashes,
      hours: 48,
      gateDays: 0,
    }),
  );
}

export async function capture(stream: Stream, directory: string, client: Client, now: number) {
  await requirePrivateDirectory(directory);

  if (now >= EXPIRES)
    throw new CaptureFailed({
      message: "Source window expired. Only retained evidence can be judged.",
    });

  const eligible =
    stream === "ssr"
      ? now >= WINDOW_END + 300_000
        ? 48
        : 0
      : Math.max(0, Math.min(48, Math.floor((now - WINDOW_START - 720000) / HOUR_MS)));

  const started = performance.now();
  const clock = () => now + Math.ceil(performance.now() - started);
  const pending: number[] = [];

  for (let index = 0; index < eligible; index++) {
    const marker = await readPrivate(join(directory, localSlot(stream, index) + ".verified"), 64);

    if (!marker) {
      pending.push(index);
      continue;
    }

    const bytes = await readPrivate(
      join(directory, localSlot(stream, index) + ".json"),
      sizeLimit(stream),
    );

    if (!bytes) pending.push(index);
    else if (digest(bytes) !== marker.toString("ascii"))
      throw new CaptureFailed({
        message: "Verified local evidence has changed for " + localSlot(stream, index) + ".",
      });
  }

  // Protect the newest rolling log window first, then recover all older missing hours.
  const latest = pending.pop();

  if (latest !== undefined) pending.unshift(latest);
  const failed: number[] = [];

  for (const index of pending) {
    try {
      await captureSlot(directory, stream, index, client, clock);
    } catch (error) {
      failed.push(index);

      // Never print server bodies, request fields, URLs or unexpected error text.
      const detail =
        error instanceof CaptureFailed
          ? error.message
          : "Collection failed validation or transport.";

      console.error(stream + " hour " + slotName(index) + ": " + detail);
    }
  }

  if (failed.length > 0)
    throw new CaptureFailed({
      message: "Unverified " + stream + " hour indices " + failed.join(",") + ".",
    });

  if (eligible < 48) return { durableHours: eligible, final: "pending" };

  const bytes = await manifest(directory, stream);
  const key = stream + "-final.json";
  const stored = await client.get(key, 8192);

  if (stored && !bytes.equals(stored))
    throw new CaptureFailed({ message: "Durable final manifest differs from verified hours." });

  if (!stored) await client.commit(key, bytes, 8192);
  await writeImmutable(directory, stream + "-final.verified", bytes);

  return { durableHours: 48, final: "verified" };
}

export async function judge(stream: Stream, directory: string) {
  await requirePrivateDirectory(directory);
  const bytes = await manifest(directory, stream);
  const final = await readPrivate(join(directory, stream + "-final.verified"), 8192);

  if (!final?.equals(bytes))
    throw new CaptureFailed({ message: "The verified final manifest is required for evaluation." });

  async function load(index: number) {
    const input = await readPrivate(
      join(directory, localSlot(stream, index) + ".json"),
      sizeLimit(stream),
    );

    if (!input) throw new CaptureFailed({ message: "Missing observation during evaluation." });

    return decodeReceipt(input);
  }

  if (stream === "buyer") {
    const hours = [];

    for (let i = 0; i < 48; i++) hours.push(validateBuyer(await load(i), i));

    return evaluateBuyer(hours);
  }

  const hours = [];

  for (let i = 0; i < 48; i++) hours.push(validateSsr(await load(i), i));
  const { archive, ...metrics } = evaluateSsr(hours);
  await writeImmutable(directory, "ssr-archive.json", Buffer.from(JSON.stringify(archive)));

  return metrics;
}
