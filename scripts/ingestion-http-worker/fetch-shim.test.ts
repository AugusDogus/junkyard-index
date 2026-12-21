import { expect, test } from "bun:test";
import { wrapWorkerFetch, type FetchLike } from "./fetch-shim";

test("wrapWorkerFetch translates redirect: error to manual and passes non-redirect responses through", async () => {
  const seenRedirects: Array<RequestRedirect | undefined> = [];
  const baseFetch: FetchLike = async (_input, init) => {
    seenRedirects.push(init?.redirect);
    return new Response("ok", { status: 200 });
  };

  const workerFetch = wrapWorkerFetch(baseFetch);
  const res = await workerFetch("https://uwrenchandsave.com/", {
    redirect: "error",
  });

  expect(res.status).toBe(200);
  expect(await res.text()).toBe("ok");
  expect(seenRedirects).toEqual(["manual"]);
});

test("wrapWorkerFetch throws TypeError on 3xx redirect when redirect: error was requested", async () => {
  const baseFetch: FetchLike = async () =>
    new Response(null, {
      status: 302,
      headers: { location: "https://example.com/other" },
    });

  const workerFetch = wrapWorkerFetch(baseFetch);

  await expect(
    workerFetch("https://uwrenchandsave.com/", { redirect: "error" }),
  ).rejects.toThrow(TypeError);
});

test("wrapWorkerFetch leaves follow and manual requests untouched", async () => {
  const seenRedirects: Array<RequestRedirect | undefined> = [];
  const baseFetch: FetchLike = async (_input, init) => {
    seenRedirects.push(init?.redirect);
    return new Response(null, {
      status: 302,
      headers: { location: "https://example.com/next" },
    });
  };

  const workerFetch = wrapWorkerFetch(baseFetch);
  const manual = await workerFetch("https://example.com/", {
    redirect: "manual",
  });
  const follow = await workerFetch("https://example.com/", {
    redirect: "follow",
  });

  expect(manual.status).toBe(302);
  expect(follow.status).toBe(302);
  expect(seenRedirects).toEqual(["manual", "follow"]);
});
