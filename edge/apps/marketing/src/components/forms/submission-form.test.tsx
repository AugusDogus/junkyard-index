import { expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { SubmissionForm } from "./SubmissionForm.tsx";

test("contact form redirects part seekers to live vehicle search and parts bounty board", () => {
  const html = renderToStaticMarkup(<SubmissionForm kind="contact" />);
  expect(html).toContain("Looking for a specific car part?");
  expect(html).toContain('href="/search"');
  expect(html).toContain('href="/bounties"');
});

test("yard request form stays focused on adding a salvage yard", () => {
  const html = renderToStaticMarkup(<SubmissionForm kind="request-yard" />);
  expect(html).not.toContain("Looking for a specific car part?");
  expect(html).toContain("Request a Yard");
});
