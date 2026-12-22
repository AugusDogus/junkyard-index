import { expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { PartsPullerIntake, ProWaitlistForm } from "./DemandForms.tsx";

test("Pro waitlist form renders pricing and capability preferences", () => {
  const html = renderToStaticMarkup(<ProWaitlistForm sourcePage="pro" />);
  expect(html).toContain('action="/api/pro-waitlist"');
  expect(html).toContain("Parts flipper");
  expect(html).toContain("$39 / month");
  expect(html).toContain("VIN spec filters (trim, AWD/4WD, engine, trans)");
  expect(html).toContain('name="targetPrice"');
  expect(html).toContain("Request Pro Early Access");
  expect(html).not.toContain("<select");
  expect(html).toMatch(/<fieldset[^>]*class="[^"]*\bmin-w-0\b/u);
});

test("Parts Puller intake renders both buyer request and local puller tabs", () => {
  const requestHtml = renderToStaticMarkup(<PartsPullerIntake initialTab="request" />);
  expect(requestHtml).toContain('action="/api/part-pull-request"');
  expect(requestHtml).toContain("Request a Part Pull");
  expect(requestHtml).toContain("Join as a Local Puller");
  expect(requestHtml).toContain("Submit Part Pull Request");
  expect(requestHtml).toMatch(/<fieldset[^>]*class="[^"]*\bmin-w-0\b/u);

  const pullerHtml = renderToStaticMarkup(<PartsPullerIntake initialTab="puller" />);
  expect(pullerHtml).toContain('action="/api/puller-signup"');
  expect(pullerHtml).toContain("Apply as a Local Puller");
  expect(pullerHtml).toContain("Salvage yards you visit regularly");
  expect(pullerHtml).toMatch(/<fieldset[^>]*class="[^"]*\bmin-w-0\b/u);
});
