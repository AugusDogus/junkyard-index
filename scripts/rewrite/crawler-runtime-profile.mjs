// Run a compiled crawler against a separate loopback origin in a Linux workerd process.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { resumeCensus } from "./crawler-runtime-resume.mjs";
import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { copyFile, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";

const [compiled, originEntry, workload] = process.argv.slice(2);
assert(compiled && originEntry && workload, "Pass the compiled Worker, origin entry and workload path.");
const workerd = process.env.WORKERD_BIN;
assert(workerd, "Set WORKERD_BIN to the installed workerd binary.");
const work = await mkdtemp(join(tmpdir(), "crawler-workerd-"));
const clockTicks = Number(execFileSync("getconf", ["CLK_TCK"], { encoding: "utf8" }).trim());
const processes = [];

async function port() {
  const socket = createServer();
  socket.listen(0, "127.0.0.1");
  await once(socket, "listening");
  const address = socket.address();
  assert(address && typeof address === "object");
  const closed = once(socket, "close");
  socket.close();
  await closed;
  return address.port;
}

function launch(command, args, cwd, env) {
  const child = spawn(command, args, { cwd, env, stdio: ["ignore", "ignore", "inherit"] });
  processes.push(child);
  return child;
}

async function ready(url, child) {
  for (let i = 0; i < 500; i++) {
    assert.equal(child.exitCode, null, "Process exited before it could serve requests.");
    try {
      const response = await fetch(url);
      if (response.ok) return await response.text();
    } catch {
      // The child's listener may still be starting.
    }
    await delay(10);
  }
  throw new Error("Loopback service did not become ready.");
}

async function processUsage(pid) {
  const status = await readFile("/proc/" + pid + "/status", "utf8");
  const stats = (await readFile("/proc/" + pid + "/stat", "utf8")).split(") ")[1].split(" ");
  return {
    peakRssKiB: Number(/^VmHWM:\s+(\d+) kB$/m.exec(status)?.[1]),
    cpuMs: ((Number(stats[11]) + Number(stats[12])) * 1000) / clockTicks,
  };
}

async function profile(inspectorPort, child, request) {
  const targets = JSON.parse(await ready("http://127.0.0.1:" + inspectorPort + "/json/list", child));
  const socket = new WebSocket(targets.find((target) => target.id === "crawler").webSocketDebuggerUrl);
  await once(socket, "open");
  let id = 0;
  let done = false;
  let samples = 0;
  let peakUsed = 0;
  let peakCommitted = 0;
  let peakBacking = 0;
  let peakAccounted = 0;
  const next = async () => {
    const requestId = ++id;
    const message = await new Promise((resolve, reject) => {
      function finish() {
        clearTimeout(timer);
        socket.removeEventListener("message", receive);
      }
      function receive(event) {
        const reply = JSON.parse(event.data);
        if (reply.id !== requestId) return;
        finish();
        if (reply.error) reject(new Error("Inspector rejected heap measurement: " + reply.error.message));
        else resolve(reply);
      }
      const timer = setTimeout(() => {
        finish();
        reject(new Error("Inspector timed out while measuring the active Worker."));
      },20_000);
      socket.addEventListener("message", receive);
      socket.send(JSON.stringify({ id: requestId, method:"Runtime.getHeapUsage" }));
    });
    const { usedSize, totalSize, backingStorageSize, embedderHeapUsedSize } = message.result;
    assert([usedSize, totalSize, backingStorageSize, embedderHeapUsedSize].every(Number.isFinite));
    samples++;
    peakUsed = Math.max(peakUsed, usedSize);
    peakCommitted = Math.max(peakCommitted, totalSize);
    peakBacking = Math.max(peakBacking, backingStorageSize);
    peakAccounted = Math.max(peakAccounted, usedSize + backingStorageSize + embedderHeapUsedSize);
  };
  try {
    await next();
    const before = await processUsage(child.pid);
    const t0 = performance.now();
    const measurement = (async () => {
      while (!done) {
        await next();
        await delay(10);
      }
    })();
    // Preserve both outcomes on early request failures.
    const settled = await Promise.allSettled([
      measurement,
      request().finally(() => { done = true; }),
    ]);
    for (const value of settled) if (value.status === "rejected") throw value.reason;
    const wallMs = Math.round(performance.now() - t0);
    const after = await processUsage(child.pid);
    return { result: settled[1].value, wallMs, processCpuMs: after.cpuMs - before.cpuMs,
      processPeakRssKiB: after.peakRssKiB, initialProcessPeakRssKiB: before.peakRssKiB,
      inspectorSamples: samples, sampledMaxUsedHeapBytes: peakUsed,
      sampledMaxCommittedHeapBytes: peakCommitted, sampledMaxBackingBytes: peakBacking,
      sampledMaxUsedPlusEmbedderAndBackingBytes: peakAccounted };
  } finally {
    socket.close();
  }
}

try {
  const originPort = await port();
  const appPort = await port();
  const inspectorPort = await port();
  assert.equal(new Set([originPort, appPort, inspectorPort]).size, 3);
  const origin = launch("bun", [resolve(originEntry)], process.cwd(),
    { ...process.env, CRAWLER_FIXTURE_PORT: String(originPort) });
  await ready("http://127.0.0.1:" + originPort + "/ready", origin);
  await copyFile(compiled, join(work, "worker.mjs"));
  await writeFile(join(work, "config.capnp"), `
using W = import "/workerd/workerd.capnp";
const cfg :W.Config = (
  v8Flags = ["--max-old-space-size=96", "--max-semi-space-size=4"],
  services = [
    (name="crawler", worker=(compatibilityDate="2026-09-18",
      modules=[(name="worker.mjs",esModule=embed "worker.mjs")],
      bindings=[(name="ORIGIN",service="origin")])),
    (name="origin",external=(address="127.0.0.1:${originPort}",http=())),
    (name="internet",external=(address="127.0.0.1:${originPort}",http=()))
  ],
  sockets=[(name="loopback",address="127.0.0.1:${appPort}",http=(),service="crawler")]
);`);
  const runId = randomUUID();
  const countOrigin = async () => (await fetch("http://127.0.0.1:" + originPort + "/measurements")).json();
  async function runWorker(run) {
    const worker = launch(resolve(workerd), ["serve", "--inspector-addr=127.0.0.1:" + inspectorPort,
      "config.capnp"], work, process.env);
    const url = "http://127.0.0.1:" + appPort;
    const started = performance.now();
    try {
      await ready(url + "/ready", worker);
      const listenerReadyMs = Math.round(performance.now() - started);
      const post = async (path, checkpoint) => {
        const response = await fetch(url + "/" + path, { method: "POST", body: checkpoint, headers:{"x-run-id":runId},
          signal: AbortSignal.timeout(180_000) });
        if (!response.ok) throw new Error("Crawler returned " + response.status + " " + (await response.text()).slice(0,500));
        return response.json();
      };
      return { listenerReadyMs, ...await profile(inspectorPort, worker, () =>
        run(post, async () => (await processUsage(worker.pid)).cpuMs)) };
    } finally {
      if (worker.exitCode === null && worker.signalCode === null) {
        const ended = once(worker, "exit");
        worker.kill("SIGTERM");
        await ended;
      }
    }
  }
  const [provider, mode] = workload.split("/");
  let measured;
  if (mode === "bounded") {
    const whole = await runWorker((post) => post(provider + "/complete", null));
    const initial = await countOrigin();
    const bounded = await resumeCensus(provider, runWorker);
    const final = await countOrigin();
    const witnessed = final.nativeDocuments + final.preservedPhotos - initial.nativeDocuments - initial.preservedPhotos;
    assert.equal(bounded.fixtureReads, witnessed, "Candidate count differs from independent origin data.");
    bounded.witnessed = {nativeDocuments: final.nativeDocuments-initial.nativeDocuments,
      preservedPhotos:final.preservedPhotos-initial.preservedPhotos,
      endOfInput:final.endOfInput-initial.endOfInput,storageCalls:final.storageCalls-initial.storageCalls};
    const expected = whole.result.publicationDigest ?? whole.result.digest;
    // The earlier crawler at 26d80ad5 produced these ordered publications
    // independently from the same generated native responses.
    const pins = {
      lambert: "f9c8c82c097e4005dbe7a58ee8f7e9045ec13cb26fec99df50fa4257d5276c1e",
      norbs: "cf5f8ec192711245f9a37215ca918bc8233d79fed22f14b6f4153e6bce8bd56c",
      chesterfield: "485729acf157f340507de6b66002c2a021bc8392295e69944206e899d357b098",
    };
    assert.equal(expected, pins[provider], "Publication differs from the pre-checkpoint implementation.");
    assert.equal(bounded.terminal.publicationDigest ?? bounded.terminal.digest, expected,
      "Resumed publication differs from the single-invocation baseline.");
    measured = { whole, bounded };
  } else {
    measured = await runWorker((post) => post(workload,null));
  }
  console.log(JSON.stringify({ workload, workerd: execFileSync(workerd, ["--version"], {encoding:"utf8"}).trim(),
    compiledBytes:(await stat(compiled)).size, origin: await (await fetch("http://127.0.0.1:" + originPort + "/measurements")).json(), ...measured }));
} finally {
  for (const child of processes.reverse()) {
    if (child.exitCode === null && child.signalCode === null) {
      const closed = once(child, "exit");
      child.kill("SIGTERM");
      await closed;
    }
  }
  await rm(work, {recursive:true, force:true});
}
