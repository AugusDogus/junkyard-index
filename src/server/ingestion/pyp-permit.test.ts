import { expect, spyOn, test } from "bun:test";
import { activePypPermit, configuredPypPermit } from "./pyp-permit";

test("the production client pins the workflow and declaration on every grant and finishes by ID", async () => {
  const environment = {
    VERCEL_ENV: "production",
    VERCEL_DEPLOYMENT_ID: "dpl_fixture",
    CRAWL_BUDGET_ORIGIN:
      "https://junkyard-index-rewrite-crawlbudget-fixture.augusdogus.workers.dev",
    CRAWL_BUDGET_VERCEL_KEY: "a".repeat(64),
    PYP_SHARED_BUDGET: "true",
  };
  const entries = Object.entries(environment);
  const previous = entries.map(([key]) => [key, process.env[key]] as const);
  for (const [key, value] of entries) process.env[key] = value;
  const requests: {
    path: string;
    body: unknown;
    authorization: string | null;
  }[] = [];
  const send = spyOn(globalThis, "fetch").mockImplementation(
    Object.assign(
      async (input: URL | RequestInfo, init?: RequestInit) => {
        const request = new Request(input, init);
        const path = new URL(request.url).pathname;
        requests.push({
          path,
          body: await request.json(),
          authorization: request.headers.get("authorization"),
        });
        if (path.endsWith("/finish"))
          return new Response(null, { status: 204 });
        return Response.json(
          requests.length === 1
            ? { decision: "defer", waitMs: 1 }
            : { decision: "send", validForMs: 1000 },
        );
      },
      { preconnect: globalThis.fetch.preconnect },
    ),
  );

  try {
    expect(() => activePypPermit()).toThrow(
      "no ordinary workflow writer identity",
    );
    const runId = crypto.randomUUID();
    const permit = configuredPypPermit(runId, () => "wrun_fixture");
    if (!permit) throw new Error("Expected a configured production permit.");
    const attempt = {
      id: crypto.randomUUID(),
      url: "https://www.pyp.com/inventory/",
      yard: null,
    };
    const expires = await permit.admit({
      ...attempt,
      signal: AbortSignal.timeout(1000),
    });
    expect(expires).toBeGreaterThan(performance.now());

    const outcome = {
      kind: "response",
      status: 429,
      challenge: false,
      retryAfter: "1",
    } as const;
    await permit.finish(attempt.id, outcome);
    const admission = {
      path: "/v1/vercel/pyp/admit",
      authorization: "Bearer " + environment.CRAWL_BUDGET_VERCEL_KEY,
      body: {
        ...attempt,
        day: new Date().toISOString().slice(0, 10),
        deploymentId: environment.VERCEL_DEPLOYMENT_ID,
        runId,
        workflowRunId: "wrun_fixture",
      },
    };
    expect(requests).toEqual([
      admission,
      admission,
      {
        path: "/v1/vercel/finish",
        authorization: admission.authorization,
        body: { id: attempt.id, outcome },
      },
    ]);
  } finally {
    send.mockRestore();
    for (const [key, value] of previous)
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
  }
});
