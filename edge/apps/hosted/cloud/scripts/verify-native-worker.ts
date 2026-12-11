import { verifyNativeWorker } from "./native-worker-modules.ts";

const [expected, output, ...extra] = process.argv.slice(2);

if (!expected || !output || extra.length)
  throw new Error(
    "Usage: bun run check:native-worker <expected manifest> <built module directory>",
  );

await verifyNativeWorker(expected, output);
