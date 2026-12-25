import { describe, expect, test } from "bun:test";
import { buildPostSaveNotice, resolveFirstSavePrompt } from "./saved-search-prompt.ts";

const baseInput = {
  viewer: "free" as const,
  savedCount: 0,
  query: "Honda Civic",
  activeFilterCount: 0,
  dismissed: false,
  hasSubscriptionNotice: false,
  hasSavedReceipt: false,
  saveDialogOpen: false,
  isThinOrZeroResults: false,
};

describe("resolveFirstSavePrompt", () => {
  test("shows a Free saved-search activation prompt when a signed-in Free user searches with 0 saved searches", () => {
    const prompt = resolveFirstSavePrompt(baseInput);

    expect(prompt).toEqual({
      tier: "free",
      heading: "Save this search for free",
      description:
        "Your Free account includes 1 saved search to jump back to these filters in one click. Full adds unlimited searches and daily arrival alerts.",
      ctaLabel: "Save this search",
    });
  });

  test("shows filter-only searches as eligible and preserves Full and Lite prompt copy", () => {
    const fullPrompt = resolveFirstSavePrompt({
      ...baseInput,
      viewer: "full",
      query: "",
      activeFilterCount: 1,
    });

    expect(fullPrompt?.tier).toBe("full");
    expect(fullPrompt?.heading).toBe("Save this search for daily arrival alerts");

    const litePrompt = resolveFirstSavePrompt({
      ...baseInput,
      viewer: "lite",
    });

    expect(litePrompt?.tier).toBe("lite");
    expect(litePrompt?.heading).toBe("Save this search to keep your filters");
  });

  test("suppresses the prompt for guests, unconfirmed plans, existing saved searches, empty queries, or competing notices", () => {
    const suppressedCases = [
      { viewer: "guest" as const },
      { viewer: "unconfirmed" as const },
      { viewer: undefined },
      { savedCount: null },
      { savedCount: 1 },
      { query: "   ", activeFilterCount: 0 },
      { dismissed: true },
      { hasSubscriptionNotice: true },
      { hasSavedReceipt: true },
      { saveDialogOpen: true },
      { isThinOrZeroResults: true },
    ];

    for (const overrides of suppressedCases) {
      expect(resolveFirstSavePrompt({ ...baseInput, ...overrides })).toBeNull();
    }
  });
});

describe("buildPostSaveNotice", () => {
  test("offers a qualified Full arrival-alerts upgrade path returning to the saved search editor for Free users", () => {
    const notice = buildPostSaveNotice({
      id: "saved-42",
      name: "2006 Toyota Tundra",
      tier: "free",
      emailAlertsEnabled: false,
      discordAlertsEnabled: false,
    });

    expect(notice).toEqual({
      kind: "free_upgrade_alerts",
      heading: 'Saved "2006 Toyota Tundra"',
      description:
        "Free accounts save 1 search without alerts. Start a 7-day free trial on Full (for first-time subscribers) for daily email or Discord arrival alerts.",
      manageHref: "/settings/searches",
      alertsReturnTo: "/saved-searches/saved-42/edit?focus=alerts",
      upgradeLabel: "Turn on arrival alerts",
    });
    expect(notice.description).not.toContain("$0");
    expect(notice.description).not.toContain("\u2014");
  });

  test("confirms active or paused alert channels for Full users and links straight to alert settings", () => {
    const both = buildPostSaveNotice({
      id: "s-1",
      name: "Civic Si",
      tier: "full",
      emailAlertsEnabled: true,
      discordAlertsEnabled: true,
    });

    expect(both).toEqual({
      kind: "saved_confirmed",
      heading: 'Saved "Civic Si"',
      description: "Daily email and Discord arrival alerts are active for this search.",
      editHref: "/saved-searches/s-1/edit?focus=alerts",
      editLabel: "Manage alerts",
    });

    const emailOnly = buildPostSaveNotice({
      id: "s-2",
      name: "Ford F-150",
      tier: "full",
      emailAlertsEnabled: true,
      discordAlertsEnabled: false,
    });

    expect(emailOnly.kind).toBe("saved_confirmed");
    expect(emailOnly.description).toContain("Daily email arrival alerts");

    const alertsOff = buildPostSaveNotice({
      id: "s-3",
      name: "Miata",
      tier: "full",
      emailAlertsEnabled: false,
      discordAlertsEnabled: false,
    });

    expect(alertsOff).toEqual({
      kind: "saved_confirmed",
      heading: 'Saved "Miata"',
      description:
        "Arrival alerts are off for this search. Edit it anytime to turn on email or Discord alerts.",
      editHref: "/saved-searches/s-3/edit?focus=alerts",
      editLabel: "Turn on alerts",
    });
  });

  test("confirms saved searches for Lite users", () => {
    const notice = buildPostSaveNotice({
      id: "s-lite",
      name: "Volvo 240",
      tier: "lite",
      emailAlertsEnabled: false,
      discordAlertsEnabled: false,
    });

    expect(notice).toEqual({
      kind: "saved_confirmed",
      heading: 'Saved "Volvo 240"',
      description:
        "Revisit these filters anytime from Saved searches. Upgrade to Full for daily arrival alerts.",
      editHref: "/settings/searches",
      editLabel: "Manage saved searches",
    });
  });
});
