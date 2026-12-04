import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer, type Server } from "node:http";
import { test } from "node:test";
import { getGlobalDispatcher, setGlobalDispatcher } from "undici-dispatcher";
import {
  guardCrawlDispatcher,
  protectedCrawlHosts,
} from "./crawl-origin-guard";

async function listen(server: Server, host: string) {
  server.listen(0, host);
  await once(server, "listening");
  const address = server.address();
  assert.ok(address && typeof address === "object");
  return "http://" + host + ":" + address.port;
}

test("Node fetch checks every redirect destination before opening a socket", async () => {
  let blockedHits = 0;
  const blocked = createServer((_request, reply) => {
    blockedHits++;
    reply.end("foreign");
  });
  const foreign = await listen(blocked, "127.0.0.2");
  const supported = createServer((_request, reply) => reply.end("supported"));
  const supportedOrigin = await listen(supported, "127.0.0.3");
  const primary = createServer((request, reply) => {
    if (request.url === "/foreign")
      reply.writeHead(302, { location: foreign }).end();
    else if (request.url === "/supported")
      reply.writeHead(302, { location: supportedOrigin }).end();
    else if (request.url === "/same")
      reply.writeHead(302, { location: "/done" }).end();
    else reply.end("allowed");
  });
  const source = await listen(primary, "127.0.0.1");
  const dispatcher = getGlobalDispatcher();
  try {
    assert.equal(await (await fetch(source + "/foreign")).text(), "foreign");
    assert.equal(blockedHits, 1);
    setGlobalDispatcher(
      guardCrawlDispatcher(dispatcher, (host) => host === "127.0.0.2"),
    );
    await assert.rejects(fetch(foreign));
    await assert.rejects(fetch(source + "/foreign"));
    assert.equal(blockedHits, 1);
    assert.equal(await (await fetch(source + "/same")).text(), "allowed");
    assert.equal(
      await (await fetch(source + "/supported")).text(),
      "supported",
    );
    const manual = await fetch(source + "/foreign", { redirect: "manual" });
    assert.equal(manual.status, 302);
    await manual.body?.cancel();
    assert.equal(blockedHits, 1);
  } finally {
    setGlobalDispatcher(dispatcher);
    for (const server of [primary, blocked, supported]) {
      server.closeAllConnections();
      server.close();
    }
  }
});

test("Army aliases are fenced for exactly the enrolled UTC day", (t) => {
  t.mock.method(
    Date.prototype,
    "toISOString",
    () => "2026-12-04T07:00:00.000Z",
  );
  const prior = process.env;
  process.env = {
    ...prior,
    VERCEL_ENV: "production",
    ARMY_ORDINARY_DAY: "2026-12-04",
  };
  delete process.env.URGIIS_ORDINARY_SENDERS;
  delete process.env.ARMY_SCHEDULED_DAYS;
  try {
    assert.deepEqual([...protectedCrawlHosts()].sort(), [
      "armysauto.com",
      "www.armysauto.com",
    ]);
    process.env.ARMY_ORDINARY_DAY = "2026-12-05";
    assert.deepEqual([...protectedCrawlHosts()], []);
    process.env.ARMY_ORDINARY_DAY = "2026-12-03";
    assert.deepEqual([...protectedCrawlHosts()], []);
    process.env.ARMY_SCHEDULED_DAYS = "2026-12-04,2026-12-05,2026-12-06";
    assert.deepEqual([...protectedCrawlHosts()].sort(), [
      "armysauto.com",
      "www.armysauto.com",
    ]);
    process.env.ARMY_ORDINARY_DAY = "2026-12-05";
    assert.throws(() => protectedCrawlHosts(), /duplicate enrollment/);
    delete process.env.ARMY_SCHEDULED_DAYS;
    process.env.ARMY_ORDINARY_DAY = "invalid";
    assert.throws(() => protectedCrawlHosts());
  } finally {
    process.env = prior;
  }
});

test("Detroit can enroll on one of Army's retained dates", (t) => {
  let day = "2026-12-04";
  t.mock.method(Date.prototype, "toISOString", () => day + "T07:00:00.000Z");
  const prior = process.env;
  process.env = {
    ...prior,
    VERCEL_ENV: "production",
    ARMY_SCHEDULED_DAYS: "2026-12-04,2026-12-05,2026-12-06",
    PARTSGALORE_SCHEDULED_DAYS: "2026-12-05",
  };
  delete process.env.ARMY_ORDINARY_DAY;
  delete process.env.URGIIS_ORDINARY_SENDERS;
  try {
    const army = ["armysauto.com", "www.armysauto.com"];
    const detroit = ["parts-galore.com", "www.parts-galore.com"];
    assert.deepEqual([...protectedCrawlHosts()].sort(), army);
    day = "2026-12-05";
    assert.deepEqual(
      [...protectedCrawlHosts()].sort(),
      [...army, ...detroit].sort(),
    );
    day = "2026-12-06";
    assert.deepEqual([...protectedCrawlHosts()].sort(), army);
    day = "2026-12-07";
    assert.deepEqual([...protectedCrawlHosts()], []);
  } finally {
    process.env = prior;
  }
});
