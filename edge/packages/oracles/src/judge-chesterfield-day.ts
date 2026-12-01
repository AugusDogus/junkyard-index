import { Effect } from "effect";
import { constants } from "node:fs";
import { open } from "node:fs/promises";
import { isAbsolute } from "node:path";
import { CaptureFailed, publishCapture } from "./private-capture.ts";
import { evaluateChesterfieldDay } from "./chesterfield-day.ts";

function verifyExisting(output: string, bytes: string) {
  return Effect.tryPromise({
    try: async () => {
      const file = await open(
        output,
        constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
      );

      try {
        const stat = await file.stat();

        if (
          !stat.isFile() ||
          (stat.mode & 0o777) !== 0o600 ||
          stat.size !== Buffer.byteLength(bytes)
        )
          throw Error();
        const content = Buffer.alloc(stat.size + 1);
        let used = 0;

        while (used < content.length) {
          const { bytesRead } = await file.read(content, used, content.length - used, used);

          if (bytesRead === 0) break;
          used += bytesRead;
        }

        if (used !== stat.size || !content.subarray(0, used).equals(Buffer.from(bytes)))
          throw Error();
      } finally {
        await file.close();
      }
    },
    catch: () =>
      new CaptureFailed({
        message:
          "Could not publish the private daily handoff or verify an identical earlier handoff. Inspect its bytes and permissions.",
      }),
  });
}

const [input, seal, output] = process.argv.slice(2);

const program = Effect.gen(function* () {
  if (!input || !seal || !output || !isAbsolute(input) || !isAbsolute(output))
    return yield* new CaptureFailed({
      message:
        "Supply an absolute private archive directory, the independently retained day-close SHA-256 and an absolute output filename.",
    });
  const checked = yield* evaluateChesterfieldDay(input, seal);

  if (checked.status === "held") {
    console.log(JSON.stringify(checked.report));
    process.exitCode = 2;

    return;
  }

  const bytes = JSON.stringify(checked);
  yield* publishCapture(output, bytes).pipe(Effect.catch(() => verifyExisting(output, bytes)));
  console.log(JSON.stringify(checked.report));
});

await Effect.runPromise(
  program.pipe(
    Effect.catch((error) =>
      Effect.sync(() => {
        console.error(
          error instanceof CaptureFailed
            ? error.message
            : "Could not decode the Chesterfield daily evidence. Check the collector files against the daily schemas.",
        );
        process.exitCode = 1;
      }),
    ),
  ),
);
