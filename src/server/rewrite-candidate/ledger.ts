import type { SearchWindowStart } from "~/lib/search-observation-period";
import { receiptWindow } from "../rewrite-receipts/window";
import { z } from "zod/v4";
import { DIGEST, HOUR, WINDOW_START } from "../rewrite-receipts/receipt";

export const num = (i: number) => String(i).padStart(2, "0");
export const slotPath = (i: number, s: number) =>
  "candidate-slots/" + num(i) + "/" + num(s) + ".json";
export const ledgerKey = (i: number, start: SearchWindowStart = WINDOW_START) =>
  "junkyard-index:rewrite:candidate:v1:" + start + ":" + num(i);
export const admissionKey = (
  i: number,
  start: SearchWindowStart = WINDOW_START,
) => ledgerKey(i, start) + ":scan";

export const admitScript = `
local now = redis.call('TIME')
local ms = tonumber(now[1]) * 1000 + math.floor(tonumber(now[2]) / 1000)
if ms < tonumber(ARGV[2]) or ms >= tonumber(ARGV[3]) then return 0 end
if redis.call('SET', KEYS[1], ARGV[1], 'NX', 'EXAT', ARGV[4]) then return 1 end
return 0
`;

// Run before dispatch. The slot survives interrupted or timed-out Worker calls.
// The Redis server's clock guards admission if the request crossed expiry in transit.
export const reserveScript = `
local now = redis.call('TIME')
local ms = tonumber(now[1]) * 1000 + math.floor(tonumber(now[2]) / 1000)
if ms < tonumber(ARGV[4]) or ms >= tonumber(ARGV[5]) then return 'refused' end
local current = redis.call('HGET',KEYS[1],ARGV[1])
if current then
  if string.sub(current,1,65) ~= ARGV[2] .. ':' then return 'refused' end
  return string.sub(current,66)
end
local first = redis.call('HGET',KEYS[1],'predicate:0')
local second = redis.call('HGET',KEYS[1],'predicate:1')
if first ~= ARGV[3] and second ~= ARGV[3] then
  if not first then redis.call('HSET',KEYS[1],'predicate:0',ARGV[3])
  elseif not second then redis.call('HSET',KEYS[1],'predicate:1',ARGV[3])
  else return 'refused' end
end
redis.call('HSET',KEYS[1],ARGV[1],ARGV[2] .. ':pending')
redis.call('EXPIREAT',KEYS[1],ARGV[6])
return 'fresh'
`;

export const finishScript = `
local state=redis.call('HGET',KEYS[1],ARGV[1])
if state == ARGV[2] .. ':' .. ARGV[3] then return 1 end
if state ~= ARGV[2] .. ':pending' then return 0 end
redis.call('HSET',KEYS[1],ARGV[1],ARGV[2] .. ':' .. ARGV[3])
return 1
`;
const slotsScript = `
local out={}
for i=0,15 do
 local state=redis.call('HGET',KEYS[1],'slot:' .. i)
 out[i+1]=state and string.sub(state,66) or false
end
return out
`;
type Eval = (
  script: string,
  keys: string[],
  args: (number | string)[],
) => Promise<unknown>;
export type SlotLedger = {
  admit: (index: number, buyer: string) => Promise<boolean>;
  admitted: (index: number, buyer: string) => Promise<boolean>;
  reserve: (
    index: number,
    slot: number,
    claim: string,
    predicate: string,
  ) => Promise<string>;
  finish: (
    index: number,
    slot: number,
    claim: string,
    digest: string,
  ) => Promise<boolean>;
  digests: (index: number) => Promise<(string | null)[]>;
};
export function slotLedger(
  evalScript: Eval,
  start: SearchWindowStart = WINDOW_START,
): SlotLedger {
  const { writeEnd, auditEnd } = receiptWindow(start);
  const auditSeconds = auditEnd / 1000;
  const field = (s: number) => "slot:" + s;
  return {
    admit: async (i, buyer) =>
      (await evalScript(
        admitScript,
        [admissionKey(i, start)],
        [buyer, start + (i + 1) * HOUR + 720000, writeEnd, auditSeconds],
      )) === 1,
    admitted: async (i, buyer) =>
      (await evalScript(
        "return redis.call('GET',KEYS[1])",
        [admissionKey(i, start)],
        [],
      )) === buyer,
    reserve: async (i, s, id, predicate) =>
      z
        .union([
          z.enum(["fresh", "refused", "pending"]),
          z.string().regex(DIGEST),
        ])
        .parse(
          await evalScript(
            reserveScript,
            [ledgerKey(i, start)],
            [
              field(s),
              id,
              predicate,
              start + (i + 1) * HOUR + 720000,
              writeEnd,
              auditSeconds,
            ],
          ),
        ),
    finish: async (i, s, id, digest) =>
      (await evalScript(
        finishScript,
        [ledgerKey(i, start)],
        [field(s), id, digest],
      )) === 1,
    digests: async (i) =>
      z
        .array(
          z.union([z.string().regex(DIGEST), z.literal("pending"), z.null()]),
        )
        .length(16)
        .parse(await evalScript(slotsScript, [ledgerKey(i, start)], []))
        .map((v) => (v === "pending" ? null : v)),
  };
}
