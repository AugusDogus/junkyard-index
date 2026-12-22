import { z } from "zod";
import { CFPICKANDPAY_YARD } from "./cfpickandpay-yard-metadata";
import { inventoryCheckpointFingerprint as fingerprint } from "./inventory-checkpoint-fingerprint";

export const CFPICKANDPAY_MAX_CURSOR_BYTES = 16 * 1024;

const scope = fingerprint([CFPICKANDPAY_YARD, "orlando-vehicles-table-v1"]);

const schema = z
  .object({
    source: z.literal("cfpickandpay"),
    version: z.literal(1),
    scope: z.literal(scope),
    phase: z.enum(["pending", "complete"]),
  })
  .strict();

export type CfpickandpayCursor = z.infer<typeof schema> & { checksum: string };

function checkpoint(input: unknown): CfpickandpayCursor {
  const envelope = z
    .object({ checksum: z.string().optional() })
    .passthrough()
    .parse(input);
  const value = Object.fromEntries(
    Object.entries(envelope).filter(([key]) => key !== "checksum"),
  );
  const state = schema.parse(value);
  const cursor = { ...state, checksum: fingerprint(state) };
  if (
    new TextEncoder().encode(JSON.stringify(cursor)).length >
    CFPICKANDPAY_MAX_CURSOR_BYTES
  )
    throw new Error("Central Florida Pick & Pay checkpoint exceeds 16 KiB");
  return cursor;
}

function parse(input: unknown): CfpickandpayCursor {
  const v = z.object({ checksum: z.string() }).passthrough().parse(input);
  const checked = checkpoint(v);
  if (v.checksum !== checked.checksum)
    throw new Error("Central Florida Pick & Pay checkpoint checksum changed");
  return checked;
}

export const CfpickandpayCursor = {
  initial: () =>
    checkpoint({
      source: "cfpickandpay",
      version: 1,
      scope,
      phase: "pending",
    }),
  checkpoint,
  parse,
  fromWire(raw: string) {
    if (new TextEncoder().encode(raw).length > CFPICKANDPAY_MAX_CURSOR_BYTES)
      throw new Error(
        "Central Florida Pick & Pay checkpoint wire exceeds 16 KiB",
      );
    return parse(JSON.parse(raw));
  },
  serialize: (cursor: CfpickandpayCursor) => JSON.stringify(parse(cursor)),
} as const;
