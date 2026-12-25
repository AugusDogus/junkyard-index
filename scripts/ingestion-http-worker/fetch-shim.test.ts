import { expect, test } from "bun:test";
import {
  observedUpstreamCfRay,
  runWithWorkerFetchDiagnostics,
  wrapWorkerFetch,
  type FetchLike,
} from "./fetch-shim";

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
      headers: {
        location: "https://example.com/other",
        "cf-ray": "abc123-IAD",
      },
    });

  const workerFetch = wrapWorkerFetch(baseFetch);

  await expect(
    workerFetch("https://uwrenchandsave.com/", { redirect: "error" }),
  ).rejects.toThrow("cf-ray=abc123-IAD");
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

test("runWithWorkerFetchDiagnostics captures upstream cf-ray per request and prefers blocked responses", async () => {
  const workerFetch = wrapWorkerFetch(async (input) => {
    const url = String(input);
    if (url.includes("blocked")) {
      return new Response("Forbidden", {
        status: 403,
        headers: { "cf-ray": "blocked-ray-FRA" },
      });
    }
    if (url.includes("challenge-200")) {
      return new Response("<title>Client Challenge</title>", {
        status: 200,
        headers: { "cf-ray": "challenge-ray-IAD" },
      });
    }
    return new Response("ok", {
      status: 200,
      headers: { "cf-ray": "ok-ray-IAD" },
    });
  });

  const [blockedRay, challengeRay] = await Promise.all([
    runWithWorkerFetchDiagnostics(async (diagnostics) => {
      await workerFetch("https://example.com/blocked");
      await workerFetch("https://example.com/ok");
      return observedUpstreamCfRay(diagnostics);
    }),
    runWithWorkerFetchDiagnostics(async (diagnostics) => {
      await workerFetch("https://example.com/challenge-200");
      return observedUpstreamCfRay(diagnostics);
    }),
  ]);

  expect(blockedRay).toBe("blocked-ray-FRA");
  expect(challengeRay).toBe("challenge-ray-IAD");
});
