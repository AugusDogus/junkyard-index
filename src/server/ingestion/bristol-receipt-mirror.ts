import {
  createCipheriv,
  createDecipheriv,
  createHash,
  createHmac,
  hkdfSync,
  randomBytes,
} from "node:crypto";

export type BristolMirrorConfig = { origin: string; recoveryKey: Buffer };
type Kind = "receipt" | "rehearsal" | "day";
type Send = (url: URL, init: RequestInit) => Promise<Response>;
const maxBytes = 4 * 1024 * 1024;
const digest = (bytes: Uint8Array) =>
  createHash("sha256").update(bytes).digest("hex");
const derive = (seed: Buffer, purpose: string) =>
  Buffer.from(
    hkdfSync("sha256", seed, "junkyard-index/bristol-archive/v2", purpose, 32),
  );
const uuid = "[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}";
const receipt = new RegExp(
  "^rewrite/bristol-deliveries/v1/[0-9a-f]{64}/" +
    uuid +
    "/(?:plan|" +
    uuid +
    ")\\.json$",
);
const rehearsal = new RegExp(
  "^rewrite/bristol-rehearsal/(?:v2|v3)/(?:plan|" + uuid + ")\\.json$",
);
const archiveOrigin =
  "https://junkyard-index-bristol-archive.augusdogus.workers.dev";

export function bristolMirrorAccessKey(seed: Buffer) {
  if (seed.length !== 32)
    throw Error("Bristol archive requires a 32-byte recovery key");
  return derive(seed, "archive-access").toString("hex");
}

export function bristolMirrorConfig(
  origin: string | undefined,
  key: string | undefined,
): BristolMirrorConfig {
  if (origin !== archiveOrigin || !key || !/^[A-Za-z0-9_-]{43}$/.test(key))
    throw Error(
      "Bristol archive requires the project Worker origin and a 32-byte recovery key",
    );
  const recoveryKey = Buffer.from(key, "base64url");
  if (recoveryKey.length !== 32 || recoveryKey.toString("base64url") !== key)
    throw Error("Invalid Bristol archive recovery key encoding");
  return { origin, recoveryKey };
}

async function ciphertext(response: Response, limit: number) {
  const length = Number(response.headers.get("content-length"));
  if (
    response.status !== 200 ||
    response.headers.get("content-type") !== "application/octet-stream" ||
    !Number.isSafeInteger(length) ||
    length < 29 ||
    length > limit ||
    !response.body
  ) {
    await response.body?.cancel();
    throw Error("Invalid Bristol archive readback metadata");
  }
  const reader = response.body.getReader();
  const bytes = Buffer.alloc(length);
  let offset = 0;
  try {
    while (true) {
      const part = await reader.read();
      if (part.done) break;
      if (part.value.length > length - offset) {
        await reader.cancel();
        throw Error("Bristol archive exceeds its announced size");
      }
      bytes.set(part.value, offset);
      offset += part.value.length;
    }
  } finally {
    reader.releaseLock();
  }
  if (offset !== length) throw Error("Truncated Bristol archive readback");
  return bytes;
}

function object(
  config: BristolMirrorConfig,
  kind: Kind,
  identity: string,
  send: Send,
) {
  const { origin, recoveryKey } = bristolMirrorConfig(
    config.origin,
    config.recoveryKey.toString("base64url"),
  );
  const objectId = createHmac("sha256", derive(recoveryKey, "object-names"))
    .update(JSON.stringify([kind, identity]))
    .digest("hex");
  const url = new URL("/v1/bristol-archive/" + kind + "/" + objectId, origin);
  const headers = {
    authorization: "Bearer " + bristolMirrorAccessKey(recoveryKey),
  };
  return {
    objectId,
    async create(wire: Buffer) {
      if (wire.length < 29 || wire.length > maxBytes)
        throw Error("Invalid Bristol archive ciphertext size");
      const response = await send(url, {
        method: "PUT",
        headers: { ...headers, "content-type": "application/octet-stream" },
        body: new Uint8Array(wire),
        redirect: "error",
        signal: AbortSignal.timeout(5000),
      });
      await response.body?.cancel();
      if (response.status !== 201 && response.status !== 412)
        throw Error("Bristol archive create was not acknowledged");
    },
    async read(limit: number) {
      const response = await send(url, {
        method: "GET",
        headers,
        redirect: "error",
        cache: "no-store",
        signal: AbortSignal.timeout(5000),
      });
      return ciphertext(response, limit);
    },
  };
}

async function mirror(
  config: BristolMirrorConfig,
  kind: "receipt" | "rehearsal",
  pathname: string,
  bytes: Uint8Array,
  create: boolean,
  send: Send,
) {
  if (
    !(kind === "receipt" ? receipt : rehearsal).test(pathname) ||
    bytes.length < 1 ||
    bytes.length > 16384
  )
    throw Error("Unexpected Bristol receipt name or size");
  const target = object(config, kind, pathname, send);
  const key = derive(config.recoveryKey, "receipt-encryption");
  const aad = Buffer.from(
    JSON.stringify(["bristol-mirror-v2", kind, target.objectId]),
  );
  const clear = Buffer.from(
    JSON.stringify([pathname, Buffer.from(bytes).toString("base64")]),
  );
  if (create) {
    const iv = randomBytes(12);
    const cipher = createCipheriv("aes-256-gcm", key, iv);
    cipher.setAAD(aad);
    const secret = Buffer.concat([cipher.update(clear), cipher.final()]);
    try {
      await target.create(Buffer.concat([iv, cipher.getAuthTag(), secret]));
    } catch {
      /* The independent GET resolves lost write acknowledgements. */
    }
  }
  const stored = await target.read(clear.length + 28);
  const decipher = createDecipheriv("aes-256-gcm", key, stored.subarray(0, 12));
  decipher.setAAD(aad);
  decipher.setAuthTag(stored.subarray(12, 28));
  const restored = Buffer.concat([
    decipher.update(stored.subarray(28)),
    decipher.final(),
  ]);
  if (!restored.equals(clear))
    throw Error("Bristol mirror differs from the original Blob bytes");
  return {
    objectId: target.objectId,
    plaintextSha256: digest(bytes),
    ciphertextSha256: digest(stored),
  };
}

export function verifyBristolMirror(
  config: BristolMirrorConfig,
  kind: "receipt" | "rehearsal",
  pathname: string,
  bytes: Uint8Array,
  send: Send = fetch,
) {
  return mirror(config, kind, pathname, bytes, true, send);
}

export function readBristolMirror(
  config: BristolMirrorConfig,
  pathname: string,
  bytes: Uint8Array,
  send: Send = fetch,
) {
  return mirror(config, "receipt", pathname, bytes, false, send);
}

export function bristolMirrorDayTransport(
  config: BristolMirrorConfig,
  day: string,
  send: Send = fetch,
) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(day))
    throw Error("Invalid Bristol archive day");
  const remote = object(config, "day", day, send);
  return {
    async create(requested: string, wire: Buffer) {
      if (requested !== day) throw Error("Bristol archive day mismatch");
      await remote.create(wire);
    },
    async read(requested: string) {
      if (requested !== day) throw Error("Bristol archive day mismatch");
      return remote.read(maxBytes);
    },
  };
}
