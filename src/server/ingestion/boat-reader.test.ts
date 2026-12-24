import { expect, test } from "bun:test";
import { boatReader, BoatReaderConfig } from "./boat-reader";

const config: BoatReaderConfig = {
  apiKey: "boat-key",
  sandboxId: "bx_test2345",
  token: "service-token",
  proxyUrl: "http://user:pass@proxy.test:1000",
};
const HOST = "https://reader-8377.on.boat.dev?_token=port-token";

/** Boat's API and the service, with the states the machine reports in turn. */
function boat(options: { states: string[]; serviceUp?: boolean }) {
  const calls: { method: string; url: URL; body: unknown; headers: Headers }[] =
    [];
  let up = options.serviceUp ?? false;
  const states = [...options.states];
  return {
    calls,
    names: () =>
      calls.map(
        ({ method, url }) => `${method} ${url.pathname.split("/").pop()}`,
      ),
    fetch: async (input: string, init: RequestInit) => {
      const url = new URL(input);
      const method = init.method ?? "GET";
      calls.push({
        method,
        url,
        body: typeof init.body === "string" ? JSON.parse(init.body) : null,
        headers: new Headers(init.headers),
      });
      if (url.searchParams.has("_token"))
        return new Response(null, {
          status: 302,
          headers: { location: "/", "set-cookie": "_port_auth=access; Path=/" },
        });
      if (url.pathname === "/health")
        return new Response(null, { status: up ? 200 : 502 });
      if (url.pathname === "/read")
        return Response.json({
          status: 200,
          url: "https://yard.test/parts/FORD",
          redirected: false,
          headers: { "content-type": "text/html; charset=UTF-8" },
          body: "<html>é</html>",
        });
      if (url.pathname.endsWith("/host")) return Response.json({ url: HOST });
      if (url.pathname.endsWith("/commands")) up = true;
      const state = states.length > 1 ? states.shift() : states[0];
      return Response.json({ sandbox: { state } });
    },
  };
}
const sleep = async () => {};
const read = (reader: ReturnType<typeof boatReader>) =>
  reader.read(
    "https://yard.test/parts/FORD",
    "https://yard.test/parts/makes/",
    {
      signal: AbortSignal.timeout(1_000),
      timeoutMs: 40_000,
      pacingMs: 3_500,
    },
  );

test("a sleeping machine is resumed with an auto-stop, the service started once, and pages read", async () => {
  const server = boat({
    states: ["archived", "provisioning", "provisioning", "ready"],
  });
  const reader = boatReader(config, { fetch: server.fetch, sleep });
  await Promise.all([reader.ready(), reader.ready()]);

  const resume = server.calls.find(({ url }) =>
    url.pathname.endsWith("/resume"),
  );
  expect(resume?.body).toEqual({ ttlSeconds: 1200 });
  const starts = server.calls.filter(({ url }) =>
    url.pathname.endsWith("/commands"),
  );
  expect(starts).toHaveLength(1);
  expect(starts[0]?.body).toMatchObject({
    detached: true,
    env: { READER_TOKEN: "service-token" },
  });
  expect(JSON.stringify(starts[0]?.body)).not.toContain("proxy.test");

  const page = await read(reader);
  expect(page.status).toBe(200);
  expect(page.headers.get("content-type")).toBe("text/html; charset=UTF-8");
  expect(await new Response(page.body).text()).toBe("<html>é</html>");
  const sent = server.calls.at(-1);
  expect(sent?.url.href).toBe("https://reader-8377.on.boat.dev/read");
  expect(sent?.body).toMatchObject({ timeoutMs: 40_000, pacingMs: 3_500 });
  expect(sent?.headers.get("cookie")).toBe("_port_auth=access");
  expect(sent?.headers.get("x-reader-token")).toBe("service-token");
  expect(sent?.headers.get("authorization")).toBeNull();
});

test("a running machine only has its auto-stop moved", async () => {
  const server = boat({ states: ["ready"], serviceUp: true });
  await boatReader(config, { fetch: server.fetch, sleep }).ready();
  expect(server.names()).toEqual([
    "GET bx_test2345",
    "PATCH bx_test2345",
    "POST host",
    "GET ",
    "GET health",
  ]);
});

test("a machine that never wakes fails with its state, and the next call tries again", async () => {
  const server = boat({ states: ["failed"] });
  const reader = boatReader(config, { fetch: server.fetch, sleep });
  await expect(reader.ready()).rejects.toThrow("the machine is still failed");
  const before = server.calls.length;
  await expect(reader.ready()).rejects.toThrow("still failed");
  expect(server.calls.length).toBeGreaterThan(before);
});

test("the reader is configured only when every value is set", () => {
  const env = {
    BOAT_API_KEY: "boat-key",
    BOAT_READER_SANDBOX_ID: "bx_test2345",
    BOAT_READER_TOKEN: "service-token",
    INGESTION_PROXY_URL: "http://user:pass@proxy.test:1000",
  };
  expect(BoatReaderConfig.fromEnv(env)).toEqual(config);
  for (const key of Object.keys(env))
    expect(BoatReaderConfig.fromEnv({ ...env, [key]: undefined })).toBeNull();
});
