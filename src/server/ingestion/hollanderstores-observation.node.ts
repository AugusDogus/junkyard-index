import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { once } from "node:events";
import { createServer } from "node:http";
import { connect } from "node:net";
import { test } from "node:test";
import {
  Agent,
  getGlobalDispatcher,
  setGlobalDispatcher,
} from "undici/index.js";
import { Effect } from "effect";
import { fetchHollanderstoresPage } from "./hollanderstores-client";
import { observeHollanderCard } from "./hollanderstores-observation";
import { HOLLANDERSTORES_YARDS } from "./hollanderstores-yard-metadata";

for (const [code, large] of [
  ["leblancsauto", false],
  ["strickerauto", true],
] as const) {
  test(
    "archives the original " +
      code +
      " POST outside the ordinary retry boundary",
    async () => {
      const yard = HOLLANDERSTORES_YARDS.find((y) => y.code === code);
      assert.ok(yard);
      const host = new URL(yard.websiteUrl).host;
      const text =
        "<html><body>café" +
        (large ? " ".repeat(17 * 1024 * 1024) : "") +
        "</body></html>";
      const raw = Buffer.from("\ufeff" + text);
      const digest = (s: string | Buffer) =>
        createHash("sha256").update(s).digest("hex");
      let sends = 0,
        uploads = 0;
      const server = createServer(async (req, res) => {
        const chunks: Buffer[] = [];
        for await (const chunk of req) chunks.push(Buffer.from(chunk));
        if (req.headers.host === host) {
          sends++;
          assert.equal(req.headers.authorization, undefined);
          assert.equal(req.method, "POST");
          assert.equal(req.url, "/VehicleDealerSearch");
          assert.equal(
            Buffer.concat(chunks).toString(),
            "hdnChangeDisplay=card",
          );
          res
            .writeHead(200, {
              "content-type": "text/html",
              "content-length": raw.length,
            })
            .end(raw);
        } else {
          uploads++;
          assert.ok(req.url?.endsWith(large ? "/large-card" : "/observed"));
          assert.equal(Number(req.headers["content-length"]), raw.length);
          assert.equal(req.headers["x-native-method"], "POST");
          assert.equal(
            req.headers["x-native-request-sha256"],
            digest("hdnChangeDisplay=card"),
          );
          assert.equal(req.headers["x-native-sha256"], digest(raw));
          assert.equal(req.headers["x-native-yards"], yard.code);
          assert.equal(
            req.headers["x-native-logical-sha256"],
            digest(
              JSON.stringify([
                "hollanderstores",
                uploads === 1 ? "opening" : "closing",
                yard.code,
                1,
              ]),
            ),
          );
          assert.deepEqual(Buffer.concat(chunks), raw);
          res
            .writeHead(uploads === 1 ? 204 : 503, {
              etag: '"' + digest(raw) + '"',
            })
            .end();
        }
      });
      server.listen(0, "127.0.0.1");
      await once(server, "listening");
      const addr = server.address();
      assert.ok(addr && typeof addr === "object");
      const old = getGlobalDispatcher();
      const agent = new Agent({
        connect(_options, cb) {
          const socket = connect(addr.port, "127.0.0.1");
          socket.once("connect", () => cb(null, socket));
        },
      });
      setGlobalDispatcher(agent);
      try {
        const step = { runId: randomUUID(), stepId: "step-test", attempt: 1 };
        for (const phase of ["opening", "closing"] as const) {
          const capture = observeHollanderCard(yard, phase);
          const returned: string = await Effect.runPromise(
            fetchHollanderstoresPage(yard, (r) => r, 1, capture),
          );
          assert.equal(returned, text);
          const saved = capture.retain(
            { origin: "http://127.0.0.1:" + addr.port, key: "fixture" },
            step,
          );
          if (phase === "opening")
            assert.equal((await saved).sha256, digest(raw));
          else await assert.rejects(saved, /archive/);
        }
        assert.equal(sends, 2);
        assert.equal(uploads, 2);

        // Capture is optional. Reading the ordinary response without it must
        // keep the source POST and neither attempt nor require an archive write.
        assert.equal(
          await Effect.runPromise(fetchHollanderstoresPage(yard, (r) => r, 1)),
          text,
        );
        assert.equal(sends, 3);
        assert.equal(uploads, 2);
      } finally {
        setGlobalDispatcher(old);
        await agent.close();
        server.closeAllConnections();
        await new Promise<void>((resolve) => server.close(() => resolve()));
      }
    },
  );
}
