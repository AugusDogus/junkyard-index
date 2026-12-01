import { FIRST_SEARCH_WINDOW } from "~/lib/search-observation-period";
import { HourUnavailable } from "./search-hour-transfer";
import { createHmac, timingSafeEqual } from "node:crypto";
import {
  SOURCE_STAGE_BYTES,
  sourceStagePath,
  type SourceSlot,
  type StageObjects,
} from "./search-hour-blob";
import { windowExpiry } from "./search-hour-log";

export type HourKind = "buyer" | "ssr";
export type ProjectStore = {
  admit: (slot: SourceSlot) => Promise<boolean>;
  stage: (
    slot: SourceSlot,
    field: string,
    read: () => Promise<string>,
  ) => Promise<string>;
};
// Redis time governs the access check and the absolute expiry in the same atomic command.
const beforeExpiry = (position: number) => `local ts=redis.call('TIME')
if tonumber(ts[1])*1000+math.floor(tonumber(ts[2])/1000)>=tonumber(ARGV[${position}]) then return 'expired' end
`;
const quota =
  beforeExpiry(1) +
  `local n=tonumber(redis.call('HGET',KEYS[1],'access') or '0')
if n>=8 then return 0 end
redis.call('HINCRBY',KEYS[1],'access',1)
redis.call('PEXPIREAT',KEYS[1],ARGV[1])
return 1`;
const claim =
  beforeExpiry(3) +
  `local result=redis.call('HGET',KEYS[1],ARGV[1])
if result then return {0,result} end
redis.call('HSET',KEYS[1],ARGV[1],'busy:'..ARGV[2])
redis.call('PEXPIREAT',KEYS[1],ARGV[3])
return {1,''}`;
const finish =
  beforeExpiry(4) +
  `if redis.call('HGET',KEYS[1],ARGV[1])~=ARGV[2] then return 0 end
redis.call('HSET',KEYS[1],ARGV[1],ARGV[3])
redis.call('PEXPIREAT',KEYS[1],ARGV[4])
return 1`;
export type HourEval = (
  script: string,
  keys: string[],
  args: (number | string)[],
) => Promise<unknown>;
const keyFor = ({
  kind,
  index,
  windowStart = FIRST_SEARCH_WINDOW,
}: SourceSlot) =>
  "junkyard-index:rewrite:source-export:v1:{" +
  windowStart +
  ":" +
  kind +
  ":" +
  index +
  "}";
const sealed = /^sealed:(\d{1,15}):(\d{1,7}):([0-9a-f]{64})$/u;

export function projectStore(
  evaluate: HourEval,
  objects: StageObjects,
  token: string,
): ProjectStore {
  const mac = (path: string, value: string) =>
    createHmac("sha256", token)
      .update(JSON.stringify(["source-stage-v1", path, value]))
      .digest();
  const run: HourEval = async (script, keys, args) => {
    const result = await evaluate(script, keys, args);
    if (result === "expired") throw new HourUnavailable(410, "window-expired");
    return result;
  };
  const restore = async (path: string, state: string) => {
    const metadata = sealed.exec(state);
    if (!metadata) throw new HourUnavailable(503, "invalid-stage");
    const value = await objects.read(path);
    if (value === null) {
      if (Date.now() - Number(metadata[1]) < 60000)
        throw new HourUnavailable(409, "capture-running");
      throw new HourUnavailable(503, "charged-stage-unavailable");
    }
    const signature = metadata[3];
    if (
      !signature ||
      Buffer.byteLength(value) !== Number(metadata[2]) ||
      Buffer.byteLength(value) > SOURCE_STAGE_BYTES ||
      !timingSafeEqual(mac(path, value), Buffer.from(signature, "hex"))
    )
      throw new HourUnavailable(503, "invalid-stage");
    return value;
  };
  return {
    admit: async (slot) => {
      const result = await run(
        quota,
        [keyFor(slot)],
        [windowExpiry(slot.windowStart ?? FIRST_SEARCH_WINDOW)],
      );
      if (result !== 0 && result !== 1)
        throw new HourUnavailable(503, "invalid-access-counter");
      return result === 1;
    },
    stage: async (slot, field, read) => {
      const path = sourceStagePath(slot, field),
        key = keyFor(slot),
        now = Date.now(),
        expiry = windowExpiry(slot.windowStart ?? FIRST_SEARCH_WINDOW);
      const reply = await run(claim, [key], [field, now, expiry]);
      if (
        !Array.isArray(reply) ||
        reply.length !== 2 ||
        (reply[0] !== 1 && reply[0] !== 0) ||
        typeof reply[1] !== "string"
      )
        throw new HourUnavailable(503, "cache-unavailable");
      if (reply[0] === 0) {
        const state = reply[1];
        if (state.startsWith("sealed:")) return restore(path, state);
        if (state === "oversized")
          throw new HourUnavailable(413, "stage-too-large");
        const busy = /^busy:(\d{1,15})$/u.exec(state);
        if (busy && now - Number(busy[1]) < 60000)
          throw new HourUnavailable(409, "capture-running");
        throw new HourUnavailable(503, "charged-stage-unavailable");
      }
      const mark = (state: string) =>
        run(finish, [key], [field, "busy:" + now, state, expiry]);
      let value: string;
      try {
        value = await read();
        if (Buffer.byteLength(value) > SOURCE_STAGE_BYTES)
          throw new HourUnavailable(413, "stage-too-large");
      } catch (error) {
        const large = error instanceof HourUnavailable && error.status === 413;
        await mark(large ? "oversized" : "failed");
        throw new HourUnavailable(
          large ? 413 : 503,
          large ? "stage-too-large" : "charged-stage-unavailable",
        );
      }
      // Seal before upload so another invocation can verify even a lost upload acknowledgement.
      const state =
        "sealed:" +
        now +
        ":" +
        Buffer.byteLength(value) +
        ":" +
        mac(path, value).toString("hex");
      if ((await mark(state)) !== 1)
        throw new HourUnavailable(503, "stage-conflict");
      try {
        await objects.create(path, value);
      } catch (error) {
        // Only uncached authenticated readback can establish an ambiguous create succeeded.
        const previous = await restore(path, state);
        if (previous === value) return previous;
        throw error;
      }
      return restore(path, state);
    },
  };
}
