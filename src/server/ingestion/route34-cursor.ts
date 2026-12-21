import { z } from "zod";
import { inventoryCheckpointFingerprint as fingerprint } from "./inventory-checkpoint-fingerprint";
import { ROUTE34_YARD } from "./route34-yard-metadata";

export const ROUTE34_MAX_CURSOR_BYTES = 16 * 1024;

const scope = fingerprint([ROUTE34_YARD, "auburn-crush-inventory-v1"]);

const schema = z
  .object({
    source: z.literal("route34"),
    version: z.literal(1),
    scope: z.literal(scope),
    phase: z.enum(["pending", "complete"]),
  })
  .strict();

export type Route34Cursor = z.infer<typeof schema> & { checksum: string };

function checkpoint(input: unknown): Route34Cursor {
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
    ROUTE34_MAX_CURSOR_BYTES
  )
    throw new Error("Route 34 U-PULL-M checkpoint exceeds 16 KiB");
  return cursor;
}

function parse(input: unknown): Route34Cursor {
  const v = z.object({ checksum: z.string() }).passthrough().parse(input);
  const checked = checkpoint(v);
  if (v.checksum !== checked.checksum)
    throw new Error("Route 34 U-PULL-M checkpoint checksum changed");
  return checked;
}

export const Route34Cursor = {
  initial: () =>
    checkpoint({
      source: "route34",
      version: 1,
      scope,
      phase: "pending",
    }),
  checkpoint,
  parse,
  fromWire(raw: string) {
    if (new TextEncoder().encode(raw).length > ROUTE34_MAX_CURSOR_BYTES)
      throw new Error("Route 34 U-PULL-M checkpoint wire exceeds 16 KiB");
    return parse(JSON.parse(raw));
  },
  serialize: (cursor: Route34Cursor) => JSON.stringify(parse(cursor)),
} as const;
