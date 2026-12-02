import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { gunzipSync } from "node:zlib";
import { caltonBodyKey, retainCaltonBodies } from "./calton-ordinary-retention";

test("retains existing Calton parser inputs as immutable, private, content-addressed objects", async () => {
  const run = "ec5e64cc-0174-4b59-9e8c-879a7601f05d";
  const url = "https://caltonautoparts.com/";
  const document = "<html><body>Elkridge, Calton é</body></html>";
  const expectedHash = createHash("sha256").update(document).digest("hex");
  const keys: string[] = [];
  await retainCaltonBodies(
    run,
    [{ url, document }],
    "test",
    async (path, bytes, options) => {
      keys.push(path);
      expect(gunzipSync(bytes).toString("utf8")).toBe(document);
      expect(options.access).toBe("private");
      expect(options.addRandomSuffix).toBe(false);
      expect(options.allowOverwrite).toBe(false);
      return { pathname: path };
    },
  );
  expect(keys).toEqual([caltonBodyKey(run, url, expectedHash)]);
  expect(keys[0]).toEndWith(expectedHash + ".html.gz");
});
