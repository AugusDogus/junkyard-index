import { HOLLANDER_YARDS } from "../src/hollanderstores/yards.ts";
import { hollanderProfileRoster } from "./hollander-profile-fixture.ts";
import { hollanderProfileCases } from "./hollander-workerd-cases.ts";

const receipts: { yard: string; phase: string; bytes: number }[] = [];

Bun.serve({
  hostname: "127.0.0.1",
  port: Number(process.env.CRAWLER_FIXTURE_PORT),
  fetch(request) {
    const path = new URL(request.url).pathname;

    if (path === "/ready") return new Response("ready");

    if (path === "/measurements") return Response.json(receipts);
    const [, code, phase] = path.split("/");
    const sample = hollanderProfileCases.find((sample) => sample.code === code);
    const yard = HOLLANDER_YARDS.find((yard) => yard.code === code);

    if (!sample || !yard || (phase !== "opening" && phase !== "closing"))
      return new Response(null, { status: 404 });
    const html = hollanderProfileRoster(yard, sample.rows, sample.bytes, phase);
    const bytes = Buffer.byteLength(html);

    if (bytes !== sample.bytes) throw new Error("Unexpected synthetic Hollander body length.");
    receipts.push({ yard: yard.code, phase, bytes });

    return new Response(html, {
      headers: { "content-type": "text/html", "content-length": String(bytes) },
    });
  },
});
