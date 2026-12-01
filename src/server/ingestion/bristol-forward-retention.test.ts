import { expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { retainBristolDeliveryWindow } from "./bristol-forward-retention";
import {
  bristolMirrorConfig,
  verifyBristolMirror,
} from "./bristol-receipt-mirror";
import { bristolStepPrefix } from "./bristol-delivery-receipt";
import { restoreBristolArchive } from "./bristol-delivery-backup";

test("day close requires an existing creation-time mirror and restores the archive from R2", async () => {
  const step = { runId: "run", stepId: "step", attempt: 1 };
  const path = bristolStepPrefix(step) + randomUUID() + "/plan.json";
  const body = Buffer.from('{"kind":"plan","batches":[]}');
  const files = new Map([[path, body]]);
  const deliveries = { reports: [], failedReportIds: [] };
  const capture = async () => ({ files, deliveries, sourceReports: [] });
  const seed = Buffer.alloc(32, 42);
  const config = bristolMirrorConfig(
    "https://junkyard-index-bristol-archive.augusdogus.workers.dev",
    seed.toString("base64url"),
  );
  const day = "2026-12-02";
  const calls: string[] = [];
  const store = new Map<string, Uint8Array>();
  const send = async (url: URL, init: RequestInit) => {
    const kind = url.pathname.split("/")[3];
    calls.push(init.method + " " + kind);
    if (init.method === "PUT") {
      if (store.has(url.href)) return new Response(null, { status: 412 });
      store.set(
        url.href,
        new Uint8Array(await new Response(init.body).arrayBuffer()),
      );
      return new Response(null, { status: 201 });
    }
    const object = store.get(url.href);
    return object
      ? new Response(new Uint8Array(object), {
          headers: {
            "content-type": "application/octet-stream",
            "content-length": String(object.length),
          },
        })
      : new Response(null, { status: 404 });
  };
  const close = () =>
    retainBristolDeliveryWindow(config, day, [step], "test", capture, send);
  await expect(close()).rejects.toThrow();
  expect(calls).toEqual(["GET receipt"]);
  await verifyBristolMirror(config, "receipt", path, body, send);
  const result = await close();
  expect(result.deliveries).toEqual(deliveries);
  expect(result.archive).toMatchObject({ day, objects: 1, bytes: body.length });
  const dayObject = [...store].find(([name]) => name.includes("/day/"));
  if (!dayObject) throw Error("Missing day ciphertext");
  expect(
    restoreBristolArchive(
      day,
      seed,
      Buffer.from(dayObject[1]),
      result.archive.manifestSha256,
    ),
  ).toEqual(files);
  expect(calls).toEqual([
    "GET receipt",
    "PUT receipt",
    "GET receipt",
    "GET receipt",
    "PUT day",
    "GET day",
  ]);
});
