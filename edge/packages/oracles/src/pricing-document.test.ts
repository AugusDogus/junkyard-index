import { expect, test } from "bun:test";
import { Effect } from "effect";
import { comparePublicPages } from "./public-page-comparison.ts";
import { readPublicDocument } from "./public-document.ts";

test("compares streamed plan prices, alert benefits, actions and selected billing interval", () => {
  const plan = `<div role="group" aria-label="Billing interval"><button aria-pressed="true">Annual</button></div>
    <article><h2>Lite</h2><p>Save searches.</p><p><span>$2.50</span><span>/ month</span></p><p>Billed yearly</p>
    <button disabled>Checking account...</button><ul><li>Email alerts</li></ul></article>`;

  const archive = (html: string) =>
    new Map([
      [
        "/pricing",
        { status: 200, location: null, ...Effect.runSync(readPublicDocument("/pricing", html)) },
      ],
    ]);

  const expected = archive("<main></main>" + plan);
  const candidate = (content: string) => archive("<main>" + content + "</main>");

  expect(comparePublicPages(expected, candidate(plan)).differences).toEqual([]);

  for (const changed of [
    plan.replace("$2.50", "$3"),
    plan.replace("<li>Email alerts</li>", ""),
    plan.replace("button disabled", "button"),
    plan.replace('aria-pressed="true"', 'aria-pressed="false"'),
  ]) {
    expect(comparePublicPages(expected, candidate(changed)).differences).toEqual([
      { path: "/pricing", field: "pricing", count: 1 },
    ]);
  }
});
