import { Effect, Schema } from "effect";
import { CaptureFailed } from "./private-capture.ts";
import { readSearchRelease } from "./search-release-files.ts";
import { judgeSearchRelease } from "./search-release-window.ts";

try {
  const [directory, pin, ...rest] = process.argv.slice(2);

  if (!directory || !pin || rest.length)
    throw new CaptureFailed({
      message:
        "Pass the private evidence directory and the independently recorded custody manifest SHA-256.",
    });
  const input = await readSearchRelease(directory, pin);
  const verdict = await Effect.runPromise(judgeSearchRelease(input));
  console.log(JSON.stringify(verdict));

  const status = Schema.decodeUnknownSync(Schema.Literals(["pass", "fail", "unknown"]))(
    verdict.state,
  );

  process.exitCode = { pass: 0, fail: 1, unknown: 2 }[status];
} catch (error) {
  // Schema diagnostics can quote private fields from raw production evidence.
  console.error(
    error instanceof CaptureFailed
      ? error.message
      : "Invalid search release evidence. Check the custody manifest, private file permissions, schemas and receipt identities.",
  );
  process.exitCode = 3;
}
