import { get, put } from "@vercel/blob";
import { Redis } from "@upstash/redis";
import { env } from "~/env";
import {
  FIRST_SEARCH_WINDOW,
  type SearchWindowStart,
} from "~/lib/search-observation-period";
import { receiptWindow } from "./window";
import type { ReceiptStorage } from "./storage";

// An acknowledgement can be lost after either service writes. A retry may only
// complete the original reservation, and only after reading those exact bytes.
const confirm = `
local state = redis.call('GET', KEYS[1])
if state == 'stored:' .. ARGV[1] then return 1 end
if state ~= 'pending:' .. ARGV[1] then return 0 end
redis.call('SET', KEYS[1], 'stored:' .. ARGV[1], 'EXAT', ARGV[2])
return 1
`;

const stores = new Map<SearchWindowStart, ReceiptStorage>();
export function vercelReceiptStorage(
  start: SearchWindowStart = FIRST_SEARCH_WINDOW,
): ReceiptStorage {
  const storage = stores.get(start);
  if (storage) return storage;
  const redis = new Redis({
    url: env.UPSTASH_REDIS_REST_URL,
    token: env.UPSTASH_REDIS_REST_TOKEN,
    retry: { retries: 0 },
    signal: () => AbortSignal.timeout(5000),
  });
  const { statusKey, blobPrefix, auditEnd } = receiptWindow(start);
  const expireAt = auditEnd / 1000;
  const scoped: ReceiptStorage = {
    reserve: async (key, digest) =>
      (await redis.set(statusKey(key), "pending:" + digest, {
        nx: true,
        exat: expireAt,
      })) === "OK",
    state: (key) => redis.get<string>(statusKey(key)),
    states: (keys) => redis.mget<(string | null)[]>(...keys.map(statusKey)),
    commit: async (key, digest) =>
      (await redis.eval(confirm, [statusKey(key)], [digest, expireAt])) === 1,
    create: async (key, bytes) => {
      const pathname = blobPrefix + key;
      const blob = await put(pathname, Buffer.from(bytes), {
        access: "private",
        token: env.BLOB_READ_WRITE_TOKEN,
        addRandomSuffix: false,
        allowOverwrite: false,
        contentType: "application/json",
        abortSignal: AbortSignal.timeout(10000),
      });
      if (blob.pathname !== pathname)
        throw Error("Blob returned an unexpected receipt name");
    },
    read: async (key) => {
      const pathname = blobPrefix + key;
      const result = await get(pathname, {
        access: "private",
        token: env.BLOB_READ_WRITE_TOKEN,
        useCache: false,
        abortSignal: AbortSignal.timeout(10000),
      });
      if (!result) return null;
      if (result.statusCode !== 200 || result.blob.pathname !== pathname)
        throw Error("Unexpected response from private receipt storage");
      return new Uint8Array(await new Response(result.stream).arrayBuffer());
    },
  };
  stores.set(start, scoped);
  return scoped;
}
