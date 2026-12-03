import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import { convertV4MiniflareOptions, Miniflare } from "miniflare";
import { compiledWorker } from "./dashboard-rollout-fixture.ts";

const cloud = fileURLToPath(new URL("../../../apps/hosted/cloud", import.meta.url));
const script = await compiledWorker(cloud, "SourcePauseMirror");

const mirror = new Miniflare(
  convertV4MiniflareOptions({
    cf: false,
    workers: [
      {
        ...script,
        name: "mirror",
        bindings: {
          SOURCE_PAUSE_MIRROR_ENABLED: "true",
          SOURCE_PAUSE_MIRROR_MODE: "incumbent",
          SOURCE_PAUSE_TURSO_URL: "https://fixture.invalid",
          SOURCE_PAUSE_TURSO_TOKEN: "fixture",
          SOURCE_PAUSE_VERCEL_PROJECT_ID: "prj_fixture",
          SOURCE_PAUSE_VERCEL_SDK_KEY: "fixture",
        },
        hyperdrives: { DatabaseConnection: "postgresql://fixture:fixture@127.0.0.1:1/postgres" },
      },
    ],
  }),
);

try {
  const worker = await mirror.getWorker("mirror");
  const result = await worker.scheduled({ cron: "*/5 * * * *" });

  assert.equal(result.outcome, "ok");
} finally {
  await mirror.dispose();
}
