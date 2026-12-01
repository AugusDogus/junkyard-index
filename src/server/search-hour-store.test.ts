import { NEXT_SEARCH_WINDOW } from "~/lib/search-observation-period";
import { expect, test } from "bun:test";
import { spawn, execFile } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { once } from "node:events";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { promisify } from "node:util";
import {
  sourceStagePath,
  sourceStagePaths,
  type StageObjects,
} from "./search-hour-blob";
import { BUYER_WINDOW_START, BUYER_EXPIRY } from "./search-hour-log";
import { projectStore, type HourEval } from "./search-hour-store";

const server = Bun.which("redis-server");
const cli = Bun.which("redis-cli");
test.skipIf(!server || !cli)(
  "atomic Redis claims survive concurrent readers, replays, tampering and expiry",
  async () => {
    if (!server || !cli)
      throw Error("Install redis-server and redis-cli to run this fixture");
    const dir = await mkdtemp(join(tmpdir(), "hour-evidence-"));
    const socket = join(dir, "redis.sock");
    const proc = spawn(
      server,
      [
        "--port",
        "0",
        "--unixsocket",
        socket,
        "--unixsocketperm",
        "700",
        "--dir",
        dir,
        "--save",
        "",
        "--appendonly",
        "no",
      ],
      { stdio: "ignore" },
    );
    const exited = once(proc, "exit");
    const command = async (...args: string[]): Promise<unknown> => {
      const { stdout } = await promisify(execFile)(
        cli,
        ["-s", socket, "--json", ...args],
        { maxBuffer: 2 * 1024 * 1024 },
      );
      return JSON.parse(stdout);
    };
    try {
      for (let attempt = 0; ; attempt++) {
        try {
          if ((await command("PING")) === "PONG") break;
        } catch (error) {
          if (attempt === 100) throw error;
        }
        await Bun.sleep(10);
      }
      // Substitute a future expiry only in this isolated fixture so it works after December.
      let expiry = Date.now() + 300000;
      const nextExpiry = expiry + 48 * 3600000;
      const run: HourEval = (script, keys, args) =>
        command(
          "EVAL",
          script,
          String(keys.length),
          ...keys,
          ...args.map((v) =>
            String(
              v === BUYER_EXPIRY
                ? expiry
                : v === BUYER_EXPIRY + 48 * 3600000
                  ? nextExpiry
                  : v,
            ),
          ),
        );
      const bytes = new Map<string, string>();
      const objects: StageObjects = {
        create: async (path, value) => {
          if (bytes.has(path)) throw Error("Immutable");
          bytes.set(path, value);
        },
        read: async (path) => bytes.get(path) ?? null,
      };
      const store = projectStore(run, objects, "a".repeat(64)),
        otherProcess = projectStore(run, objects, "a".repeat(64));
      const slot = { kind: "buyer", index: 1 } as const,
        key =
          "junkyard-index:rewrite:source-export:v1:{" +
          BUYER_WINDOW_START +
          ":buyer:1}";
      expect(
        (
          await Promise.all(Array.from({ length: 12 }, () => store.admit(slot)))
        ).filter(Boolean),
      ).toHaveLength(8);
      expect(await command("PEXPIRETIME", key)).toBe(expiry);
      expect(new Set(sourceStagePaths()).size).toBe(288);
      expect(() => sourceStagePath(slot, "../outside")).toThrow();
      const holding = Promise.withResolvers<string>(),
        entered = Promise.withResolvers<void>();
      const first = store.stage(slot, "redis", () => {
        entered.resolve();
        return holding.promise;
      });
      await entered.promise;
      let repeated = 0;
      const repeat = async () => {
        repeated++;
        return "unexpected";
      };
      await expect(
        otherProcess.stage(slot, "redis", repeat),
      ).rejects.toMatchObject({ status: 409 });
      holding.resolve('{"capturedAt":123}');
      expect(await first).toBe('{"capturedAt":123}');
      expect(await otherProcess.stage(slot, "redis", repeat)).toBe(
        '{"capturedAt":123}',
      );
      const original = await command("HGET", key, "redis");
      if (typeof original !== "string") throw Error("Missing retained stage");
      expect(original).toMatch(/^sealed:\d+:18:[0-9a-f]{64}$/);
      expect(original).not.toContain("capturedAt");
      const nextSlot = { ...slot, windowStart: NEXT_SEARCH_WINDOW } as const;
      const nextKey =
        "junkyard-index:rewrite:source-export:v1:{1796256000000:buyer:1}";
      expect(
        (
          await Promise.all(
            Array.from({ length: 12 }, () => store.admit(nextSlot)),
          )
        ).filter(Boolean),
      ).toHaveLength(8);
      expect(await command("PEXPIRETIME", nextKey)).toBe(nextExpiry);
      const nextLog = sourceStagePath(nextSlot, "log-0");
      expect(sourceStagePath(slot, "log-0")).toBe(
        "rewrite/2026-12-01/source-stages/v1/buyer/01/log-0.json",
      );
      expect(nextLog).toBe(
        "rewrite/2026-12-03/source-stages/v1/buyer/01/log-0.json",
      );
      expect(
        new Set([
          ...sourceStagePaths(),
          ...sourceStagePaths(NEXT_SEARCH_WINDOW),
        ]).size,
      ).toBe(576);
      const pending = Promise.withResolvers<string>(),
        requested = Promise.withResolvers<void>();
      const log = store.stage(nextSlot, "log-0", () => {
        requested.resolve();
        return pending.promise;
      });
      await requested.promise;
      await expect(
        otherProcess.stage(nextSlot, "log-0", repeat),
      ).rejects.toMatchObject({ status: 409 });
      pending.resolve('{"rows":0}');
      expect(await log).toBe('{"rows":0}');
      expect(await otherProcess.stage(nextSlot, "log-0", repeat)).toBe(
        '{"rows":0}',
      );
      bytes.set(sourceStagePath(nextSlot, "redis"), '{"capturedAt":123}');
      await command("HSET", nextKey, "redis", original);
      await expect(
        otherProcess.stage(nextSlot, "redis", repeat),
      ).rejects.toMatchObject({ reason: "invalid-stage" });
      bytes.set(sourceStagePath(slot, "log-0"), '{"capturedAt":123}');
      await command("HSET", key, "log-0", original);
      await expect(
        otherProcess.stage(slot, "log-0", repeat),
      ).rejects.toMatchObject({ status: 503, reason: "invalid-stage" });
      bytes.set(sourceStagePath(slot, "redis"), '{"capturedAt":999}');
      await expect(
        otherProcess.stage(slot, "redis", repeat),
      ).rejects.toMatchObject({ status: 503 });

      await expect(
        store.stage(slot, "log-1", async () => {
          throw Error("private backend failure");
        }),
      ).rejects.toMatchObject({ status: 503 });
      await expect(
        otherProcess.stage(slot, "log-1", repeat),
      ).rejects.toMatchObject({ status: 503 });
      await expect(
        store.stage(slot, "log-2", async () => "é".repeat(393217)),
      ).rejects.toMatchObject({ status: 413 });
      await expect(
        otherProcess.stage(slot, "log-2", repeat),
      ).rejects.toMatchObject({ status: 413 });
      await command("HSET", key, "source", "busy:" + (Date.now() - 120000));
      await expect(
        otherProcess.stage(slot, "source", repeat),
      ).rejects.toMatchObject({ status: 503 });
      const ssr = { kind: "ssr", index: 1 } as const;
      const lostReply = projectStore(
        run,
        {
          ...objects,
          create: async (path, value) => {
            await objects.create(path, value);
            throw Error("Lost acknowledgement");
          },
        },
        "a".repeat(64),
      );
      expect(
        await lostReply.stage(ssr, "ssr", async () => "sealed SSR result"),
      ).toBe("sealed SSR result");
      expect(await otherProcess.stage(ssr, "ssr", repeat)).toBe(
        "sealed SSR result",
      );
      const interrupted = { kind: "ssr", index: 2 } as const;
      const broken = projectStore(
        run,
        {
          ...objects,
          create: async () => {
            throw Error("Interrupted before upload");
          },
        },
        "a".repeat(64),
      );
      await expect(
        broken.stage(interrupted, "ssr", async () => "lost bytes"),
      ).rejects.toMatchObject({ status: 409 });
      await expect(
        otherProcess.stage(interrupted, "ssr", repeat),
      ).rejects.toMatchObject({ status: 409 });
      const expired = { kind: "buyer", index: 2 } as const;
      expiry = Date.now() - 1000;
      await expect(store.admit(expired)).rejects.toMatchObject({ status: 410 });
      await expect(store.stage(expired, "redis", repeat)).rejects.toMatchObject(
        { status: 410 },
      );
      expect(await command("EXISTS", key.replace("buyer:1", "buyer:2"))).toBe(
        0,
      );
      expect(repeated).toBe(0);
    } finally {
      proc.kill("SIGTERM");
      await exited;
      await rm(dir, { recursive: true, force: true });
    }
  },
);
