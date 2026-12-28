import { describe, expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import type { Candidate, SavedSearchClient } from "./client.ts";
import { prepareQuickStartSavedSearch, SavedRows } from "./rows.tsx";

const stubClient: SavedSearchClient = {
  load: { kind: "loading" },
  busy: false,
  refreshing: false,
  error: "",
  lastErrorStatus: () => null,
  lastFailure: () => null,
  change: async () => null,
  refresh: () => undefined,
};

describe("prepareQuickStartSavedSearch", () => {
  test("rejects blank or whitespace-only vehicle input", () => {
    const empty = prepareQuickStartSavedSearch({
      query: "   ",
      tier: "full",
      emailAlertsEnabled: true,
      discordAlertsEnabled: true,
      discordReady: true,
    });

    expect(empty.ok).toBe(false);

    if (!empty.ok) {
      expect(empty.message).toContain("Enter a vehicle");
    }
  });

  test("builds a Full create command with daily email and Discord alerts when ready", () => {
    const ready = prepareQuickStartSavedSearch({
      query: "  2006 Honda Civic  ",
      tier: "full",
      emailAlertsEnabled: true,
      discordAlertsEnabled: true,
      discordReady: true,
    });

    expect(ready).toEqual({
      ok: true,
      command: {
        action: "create",
        name: "2006 Honda Civic",
        query: "2006 Honda Civic",
        filters: { sortBy: "newest", yardTypes: ["self_service"] },
        emailAlertsEnabled: true,
        discordAlertsEnabled: true,
      },
    });

    const noDiscord = prepareQuickStartSavedSearch({
      query: "Ford F-150",
      tier: "full",
      emailAlertsEnabled: true,
      discordAlertsEnabled: true,
      discordReady: false,
    });

    expect(noDiscord).toEqual({
      ok: true,
      command: {
        action: "create",
        name: "Ford F-150",
        query: "Ford F-150",
        filters: { sortBy: "newest", yardTypes: ["self_service"] },
        emailAlertsEnabled: true,
        discordAlertsEnabled: false,
      },
    });
  });

  test("keeps alerts disabled for free and lite tiers", () => {
    const free = prepareQuickStartSavedSearch({
      query: "Toyota Tacoma",
      tier: "free",
      emailAlertsEnabled: true,
      discordAlertsEnabled: true,
      discordReady: true,
    });

    expect(free).toEqual({
      ok: true,
      command: {
        action: "create",
        name: "Toyota Tacoma",
        query: "Toyota Tacoma",
        filters: { sortBy: "newest", yardTypes: ["self_service"] },
        emailAlertsEnabled: false,
        discordAlertsEnabled: false,
      },
    });
  });

  test("returns specific validation errors for invalid VIN patterns, unreadable syntax, and >512-byte queries", () => {
    const badVin = prepareQuickStartSavedSearch({
      query: "HondaCivicCoupeEX",
      tier: "full",
      emailAlertsEnabled: true,
      discordAlertsEnabled: false,
      discordReady: false,
    });

    expect(badVin).toEqual({
      ok: false,
      message: "Enter a complete 17-position VIN pattern or use keywords.",
    });

    const wildcardVin = prepareQuickStartSavedSearch({
      query: "Honda*",
      tier: "full",
      emailAlertsEnabled: true,
      discordAlertsEnabled: false,
      discordReady: false,
    });

    expect(wildcardVin).toEqual({
      ok: false,
      message: "Enter a complete 17-position VIN pattern or use keywords.",
    });

    const badSyntax = prepareQuickStartSavedSearch({
      query: 'Civic "EX',
      tier: "full",
      emailAlertsEnabled: true,
      discordAlertsEnabled: false,
      discordReady: false,
    });

    expect(badSyntax.ok).toBe(false);

    if (!badSyntax.ok) {
      expect(badSyntax.message).toContain("plain keywords");
      expect(badSyntax.message).not.toContain("512");
    }

    const tooLong = prepareQuickStartSavedSearch({
      query: "a".repeat(520),
      tier: "full",
      emailAlertsEnabled: true,
      discordAlertsEnabled: false,
      discordReady: false,
    });

    expect(tooLong.ok).toBe(false);

    if (!tooLong.ok) {
      expect(tooLong.message).toContain("512");
    }
  });
});

describe("SavedRows inline empty starter", () => {
  test("renders inline alert starter for empty Full accounts and adapts heading after checkout", () => {
    const model: Candidate = {
      owner: "candidate",
      tier: "full",
      discordReady: false,
      searches: [],
    };

    const standardHtml = renderToStaticMarkup(<SavedRows model={model} client={stubClient} />);

    expect(standardHtml).toContain("No saved searches yet");
    expect(standardHtml).toContain('action="/search"');
    expect(standardHtml).toContain("Save &amp; turn on alerts");
    expect(standardHtml).toContain("Daily email alerts");
    expect(standardHtml).toContain("Tracks nationwide self-service yards by default.");
    expect(standardHtml).toContain('href="/settings/notifications"');
    expect(standardHtml).toContain('href="/search?focus=search"');
    expect(standardHtml).not.toContain("\u2014");

    const checkoutHtml = renderToStaticMarkup(
      <SavedRows model={model} client={stubClient} checkoutSuccess={true} />,
    );

    expect(checkoutHtml).toContain("Set up your first arrival alert");
    expect(checkoutHtml).toContain("Save &amp; turn on alerts");
  });

  test("renders inline free starter without alert checkboxes and keeps trial CTA", () => {
    const model: Candidate = {
      owner: "candidate",
      tier: "free",
      discordReady: false,
      searches: [],
    };

    const html = renderToStaticMarkup(<SavedRows model={model} client={stubClient} />);

    expect(html).toContain("No saved searches yet");
    expect(html).toContain("Save search");
    expect(html).not.toContain("Daily email alerts");
    expect(html).toContain('href="/subscribe?tier=full&amp;interval=annual"');
    expect(html).toContain('href="/search?focus=search"');
  });
});
