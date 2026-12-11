import { expect, test } from "bun:test";
import { ALSHNED_CONTACT } from "@junkyard-index/crawlers/alshned";
import { receiveBristol } from "./transport.ts";

test("checks the destination and expires the lease before invoking fetch", async () => {
  let sends = 0;

  const send = async () => {
    sends++;

    return new Response();
  };

  expect((await receiveBristol(ALSHNED_CONTACT, 5, () => 5, send)).observation.rejection).toBe(
    "expired",
  );
  await expect(receiveBristol("https://example.org/", 10, () => 0, send)).rejects.toThrow(
    "Destination",
  );
  expect(sends).toBe(0);
});

test("records the HTTP outcome and never follows redirect or challenge responses", async () => {
  for (const [status, text, rejection] of [
    [302, "", "status"],
    [429, "wait", "status"],
    [200, "<title>Just a moment</title>", "challenge"],
  ] as const) {
    let sends = 0;

    const receipt = await receiveBristol(
      ALSHNED_CONTACT,
      1,
      () => 0,
      async (_url, options) => {
        sends++;
        expect(options.redirect).toBe("manual");

        return new Response(text, {
          status,
          headers: {
            "content-type": "text/html",
            "retry-after": "120",
            location: "https://example.org/",
          },
        });
      },
    );

    expect(receipt.observation).toEqual({
      outcome: {
        kind: "response",
        status,
        challenge: rejection === "challenge",
        retryAfter: "120",
      },
      rejection,
    });
    expect(receipt.html).toBe("");
    expect(sends).toBe(1);
  }
});

test("retains complete UTF-8 HTML and refuses truncated and oversized streams", async () => {
  const read = (text: string, length: string) =>
    receiveBristol(
      ALSHNED_CONTACT,
      1,
      () => 0,
      async () =>
        new Response(text, { headers: { "content-type": "text/html", "content-length": length } }),
    );

  expect((await read("<p>é</p>", "9")).html).toBe("<p>é</p>");
  expect((await read("partial", "100")).observation.rejection).toBe("invalid-html");
  expect((await read("x".repeat(2097153), "2097153")).observation.rejection).toBe("invalid-html");
});
