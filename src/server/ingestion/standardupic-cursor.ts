import { z } from "zod";
import { inventoryCheckpointFingerprint as fingerprint } from "./inventory-checkpoint-fingerprint";
import { STANDARDUPIC_YARD } from "./standardupic-yard-metadata";

export const STANDARDUPIC_MAX_CURSOR_BYTES = 16 * 1024;

const scope = fingerprint([
  STANDARDUPIC_YARD,
  "toronto-upic-published-sheet-v1",
]);

const schema = z
  .object({
    source: z.literal("standardupic"),
    version: z.literal(1),
    scope: z.literal(scope),
    phase: z.enum(["pending", "complete"]),
  })
  .strict();

export type StandardupicCursor = z.infer<typeof schema> & { checksum: string };

function checkpoint(input: unknown): StandardupicCursor {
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
    STANDARDUPIC_MAX_CURSOR_BYTES
  )
    throw new Error("Standard Auto Wreckers checkpoint exceeds 16 KiB");
  return cursor;
}

function parse(input: unknown): StandardupicCursor {
  const v = z.object({ checksum: z.string() }).passthrough().parse(input);
  const checked = checkpoint(v);
  if (v.checksum !== checked.checksum)
    throw new Error("Standard Auto Wreckers checkpoint checksum changed");
  return checked;
}

export const StandardupicCursor = {
  initial: () =>
    checkpoint({
      source: "standardupic",
      version: 1,
      scope,
      phase: "pending",
    }),
  checkpoint,
  parse,
  fromWire(raw: string) {
    if (new TextEncoder().encode(raw).length > STANDARDUPIC_MAX_CURSOR_BYTES)
      throw new Error("Standard Auto Wreckers checkpoint wire exceeds 16 KiB");
    return parse(JSON.parse(raw));
  },
  serialize: (cursor: StandardupicCursor) => JSON.stringify(parse(cursor)),
} as const;
