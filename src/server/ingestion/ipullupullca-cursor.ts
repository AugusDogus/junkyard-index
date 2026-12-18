import { z } from "zod";
import { inventoryCheckpointFingerprint as fingerprint } from "./inventory-checkpoint-fingerprint";
import {
  IPullUPullCaDirectorySchema,
  IPullUPullCaMakePageSchema,
} from "./ipullupullca-parser";
import { IPULLUPULLCA_YARD } from "./ipullupullca-yard-metadata";

export const IPULLUPULLCA_MAX_CURSOR_BYTES = 8 * 1024 * 1024;

const scope = fingerprint([
  IPULLUPULLCA_YARD,
  "edmonton-directory-all-makes-v1",
]);

const base = {
  source: z.literal("ipullupullca"),
  version: z.literal(1),
  scope: z.literal(scope),
};

const schema = z.discriminatedUnion("phase", [
  z.object({ ...base, phase: z.literal("directory") }).strict(),
  z
    .object({
      ...base,
      phase: z.literal("fetching"),
      directory: IPullUPullCaDirectorySchema,
      pages: z.array(IPullUPullCaMakePageSchema).max(100),
    })
    .strict(),
  z.object({ ...base, phase: z.literal("complete") }).strict(),
]);

export type IPullUPullCaCursor = z.infer<typeof schema> & { checksum: string };

function checkpoint(input: unknown): IPullUPullCaCursor {
  const envelope = z
    .object({ checksum: z.string().optional() })
    .passthrough()
    .parse(input);
  const value = Object.fromEntries(
    Object.entries(envelope).filter(([key]) => key !== "checksum"),
  );
  const state = schema.parse(value);
  if (state.phase === "fetching") {
    if (state.pages.length >= state.directory.makes.length)
      throw new Error(
        "iPull-uPull Canada fetching checkpoint must transition to complete once all makes are fetched",
      );
    for (const [index, page] of state.pages.entries()) {
      if (page.make !== state.directory.makes[index])
        throw new Error(
          "iPull-uPull Canada checkpoint lost its contiguous directory make prefix",
        );
    }
  }
  const cursor = { ...state, checksum: fingerprint(state) };
  if (
    new TextEncoder().encode(JSON.stringify(cursor)).length >
    IPULLUPULLCA_MAX_CURSOR_BYTES
  )
    throw new Error("iPull-uPull Canada checkpoint exceeds 8 MiB");
  return cursor;
}

function parse(input: unknown): IPullUPullCaCursor {
  const v = z.object({ checksum: z.string() }).passthrough().parse(input);
  const checked = checkpoint(v);
  if (v.checksum !== checked.checksum)
    throw new Error("iPull-uPull Canada checkpoint checksum changed");
  return checked;
}

export const IPullUPullCaCursor = {
  initial: () =>
    checkpoint({
      source: "ipullupullca",
      version: 1,
      scope,
      phase: "directory",
    }),
  checkpoint,
  parse,
  fromWire(raw: string) {
    if (new TextEncoder().encode(raw).length > IPULLUPULLCA_MAX_CURSOR_BYTES)
      throw new Error("iPull-uPull Canada checkpoint wire exceeds 8 MiB");
    return parse(JSON.parse(raw));
  },
  serialize: (cursor: IPullUPullCaCursor) => JSON.stringify(parse(cursor)),
} as const;
