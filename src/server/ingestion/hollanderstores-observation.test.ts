import { createHash, randomUUID } from "node:crypto";
import { expect, test } from "bun:test";
import { Effect } from "effect";
import { fetchHollanderstoresPage } from "./hollanderstores-client";
import { observeHollanderCard } from "./hollanderstores-observation";
import { HOLLANDERSTORES_YARDS } from "./hollanderstores-yard-metadata";
import { withLoopbackUndici } from "./loopback-undici-test-support";

const digest = (value: string | Buffer) =>
  createHash("sha256").update(value).digest("hex");

test.each([
  ["leblancsauto", "/observed", 0],
  ["strickerauto", "/large-card", 17 * 1024 * 1024],
] as const)(
  "archives the original %s POST outside the ordinary retry boundary",
  async (code, operation, padding) => {
    const yard = HOLLANDERSTORES_YARDS.find((y) => y.code === code);
    if (!yard) throw new Error(`${code} is not a Hollander yard.`);
    const host = new URL(yard.websiteUrl).host;
    const text = `<html><body>café${" ".repeat(padding)}</body></html>`;
    const raw = Buffer.from("\ufeff" + text);
    const sends: unknown[] = [];
    const uploads: unknown[] = [];
    await withLoopbackUndici(
      async (req, res) => {
        const chunks: Buffer[] = [];
        for await (const chunk of req) chunks.push(Buffer.from(chunk));
        const body = Buffer.concat(chunks);
        if (req.headers.host === host) {
          sends.push([
            req.method,
            req.url,
            req.headers.authorization,
            body.toString(),
          ]);
          res
            .writeHead(200, {
              "content-type": "text/html",
              "content-length": raw.length,
            })
            .end(raw);
          return;
        }
        uploads.push({
          operation: req.url?.slice(req.url.lastIndexOf("/")),
          length: Number(req.headers["content-length"]),
          method: req.headers["x-native-method"],
          request: req.headers["x-native-request-sha256"],
          response: req.headers["x-native-sha256"],
          yards: req.headers["x-native-yards"],
          logical: req.headers["x-native-logical-sha256"],
          sameBytes: body.equals(raw),
        });
        res
          .writeHead(uploads.length === 1 ? 204 : 503, {
            etag: `"${digest(raw)}"`,
          })
          .end();
      },
      async (origin) => {
        const step = { runId: randomUUID(), stepId: "step-test", attempt: 1 };
        for (const phase of ["opening", "closing"] as const) {
          const capture = observeHollanderCard(yard, phase);
          const returned: string = await Effect.runPromise(
            fetchHollanderstoresPage(yard, (r) => r, 1, capture),
          );
          expect(returned === text).toBe(true);
          const saved = capture.retain({ origin, key: "fixture" }, step);
          if (phase === "opening")
            expect((await saved).sha256).toBe(digest(raw));
          else await expect(saved).rejects.toThrow(/archive/);
        }
        // Capture is optional. Reading the ordinary response without it must
        // keep the source POST and neither attempt nor require an archive write.
        const plain: string = await Effect.runPromise(
          fetchHollanderstoresPage(yard, (r) => r, 1),
        );
        expect(plain === text).toBe(true);
      },
    );
    const upload = (phase: string) => ({
      operation,
      length: raw.length,
      method: "POST",
      request: digest("hdnChangeDisplay=card"),
      response: digest(raw),
      yards: code,
      logical: digest(JSON.stringify(["hollanderstores", phase, code, 1])),
      sameBytes: true,
    });
    expect(uploads).toEqual([upload("opening"), upload("closing")]);
    const send = [
      "POST",
      "/VehicleDealerSearch",
      undefined,
      "hdnChangeDisplay=card",
    ];
    expect(sends).toEqual([send, send, send]);
  },
  60_000,
);
