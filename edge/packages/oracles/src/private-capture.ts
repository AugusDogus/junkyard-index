import { link, mkdtemp, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { Effect, Schema } from "effect";

export class CaptureFailed extends Schema.TaggedError<CaptureFailed>()("CaptureFailed", {
  message: Schema.String,
}) {}

export function publishCapture(output: string, contents: string) {
  return Effect.tryPromise({
    try: async () => {
      const staging = await mkdtemp(join(dirname(output), ".capture-"));
      const file = join(staging, "capture.json");

      try {
        await writeFile(file, contents, { flag: "wx", mode: 0o600 });
        await link(file, output);
      } finally {
        await rm(staging, { recursive: true, force: true });
      }
    },
    catch: () =>
      new CaptureFailed({
        message:
          "Could not publish the capture. Choose a new filename in a writable private directory.",
      }),
  });
}
