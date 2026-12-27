import { describe, expect, test } from "bun:test";
import http from "node:http";
import https from "node:https";
import net from "node:net";

describe("external test network guard", () => {
  test("blocks non-local fetch immediately and names the host", async () => {
    await expect(fetch("https://example.com/live-check")).rejects.toThrow(
      /External network access blocked in tests: fetch https:\/\/example\.com\/live-check \(host "example\.com" is not local\)/u,
    );
  });

  test("blocks non-local http, https, net, and WebSocket requests immediately", () => {
    expect(() => http.get("http://example.com/")).toThrow(
      /External network access blocked in tests: http\.get http:\/\/example\.com\/ \(host "example\.com" is not local\)/u,
    );
    expect(() => https.request("https://example.com/")).toThrow(
      /External network access blocked in tests: https\.request https:\/\/example\.com\/ \(host "example\.com" is not local\)/u,
    );
    expect(() => net.connect({ host: "example.com", port: 443 })).toThrow(
      /External network access blocked in tests: net\.connect example\.com:443 \(host "example\.com" is not local\)/u,
    );
    expect(() => new WebSocket("wss://example.com/ws")).toThrow(
      /External network access blocked in tests: WebSocket wss:\/\/example\.com\/ws \(host "example\.com" is not local\)/u,
    );
  });

  test("allows loopback requests to local test servers", async () => {
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch: () => new Response("ok"),
    });
    try {
      const response = await fetch(`http://127.0.0.1:${server.port}/ping`);
      expect(response.status).toBe(200);
      expect(await response.text()).toBe("ok");
    } finally {
      await server.stop(true);
    }
  });
});
