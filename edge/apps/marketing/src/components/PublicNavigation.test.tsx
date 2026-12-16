import { expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { accountInitials } from "./header-account.ts";
import { PublicHeader } from "./PublicNavigation.tsx";

function junkyardLinks(pathname: string, activeSection?: string) {
  const props = activeSection === undefined ? { pathname } : { pathname, activeSection };
  const html = renderToStaticMarkup(<PublicHeader {...props} returnPath={null} />);

  return html.match(/<a href="\/junkyards"[^>]*>/gu) ?? [];
}

test("identifies the exact page and the current section in both nav bars", () => {
  for (const [pathname, value] of [
    ["/junkyards", "page"],
    ["/junkyards/texas", "true"],
    ["/junkyards/texas/a-yard/page/2", "true"],
  ] as const) {
    const links = junkyardLinks(pathname);

    expect(links).toHaveLength(2);
    expect(links.every((link) => link.includes(`aria-current="${value}"`))).toBe(true);
  }

  expect(junkyardLinks("/junkyards-example").every((link) => !link.includes("aria-current"))).toBe(
    true,
  );
});

test("identifies the current section in the reusable yard page shell", () => {
  const links = junkyardLinks("/build-data/yard-shell", "/junkyards");

  expect(links).toHaveLength(2);
  expect(links.every((link) => link.includes('aria-current="true"'))).toBe(true);
});

test("derives clean initials for signed-in account menu avatars", () => {
  expect(accountInitials({ name: "Augie Luebbers", email: "augie@example.com", image: null })).toBe(
    "AL",
  );
  expect(accountInitials({ name: "  ", email: "driver@example.com", image: null })).toBe("D");
  expect(accountInitials({ name: null, email: "driver@example.com", image: null })).toBe("D");
});
