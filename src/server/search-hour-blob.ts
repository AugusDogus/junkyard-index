import {
  FIRST_SEARCH_WINDOW,
  type SearchWindowStart,
} from "~/lib/search-observation-period";
import { get, put } from "@vercel/blob";
import { boundedText } from "./search-hour-transfer";
import type { HourKind } from "./search-hour-store";

const fields = {
  buyer: ["redis", "log-0", "log-1", "log-2", "source"],
  ssr: ["ssr"],
};
export const SOURCE_STAGE_BYTES = 768 * 1024;
export type SourceSlot = {
  kind: HourKind;
  index: number;
  windowStart?: SearchWindowStart;
};

export function sourceStagePath(
  { kind, index, windowStart = FIRST_SEARCH_WINDOW }: SourceSlot,
  field: string,
) {
  if (
    !Number.isInteger(index) ||
    index < 0 ||
    index >= 48 ||
    !fields[kind].includes(field)
  )
    throw Error("Invalid source stage");
  return (
    "rewrite/" +
    new Date(windowStart).toISOString().slice(0, 10) +
    "/source-stages/v1/" +
    kind +
    "/" +
    String(index).padStart(2, "0") +
    "/" +
    field +
    ".json"
  );
}
export function sourceStagePaths(
  windowStart: SearchWindowStart = FIRST_SEARCH_WINDOW,
): string[] {
  return (["buyer", "ssr"] as const).flatMap((kind) =>
    Array.from({ length: 48 }, (_, index) =>
      fields[kind].map((field) =>
        sourceStagePath({ kind, index, windowStart }, field),
      ),
    ).flat(),
  );
}

export type StageObjects = {
  create: (path: string, value: string) => Promise<void>;
  read: (path: string) => Promise<string | null>;
};
export function privateStageObjects(token: string): StageObjects {
  return {
    create: async (path, value) => {
      const result = await put(path, Buffer.from(value), {
        access: "private",
        token,
        addRandomSuffix: false,
        allowOverwrite: false,
        contentType: "application/json",
        abortSignal: AbortSignal.timeout(10000),
      });
      if (result.pathname !== path) throw Error("Wrong Blob stage returned");
    },
    read: async (path) => {
      const result = await get(path, {
        access: "private",
        token,
        useCache: false,
        abortSignal: AbortSignal.timeout(10000),
      });
      if (!result) return null;
      if (
        result.statusCode !== 200 ||
        result.blob.pathname !== path ||
        result.blob.size > SOURCE_STAGE_BYTES
      )
        throw Error("Invalid Blob stage metadata");
      return boundedText(result.stream, SOURCE_STAGE_BYTES);
    },
  };
}
