import { describe, expect, test } from "bun:test";
import {
  buildPostSaveNotice,
  buildSaveOutcomeNotice,
  resolveFirstSavePrompt,
} from "./saved-search-prompt.ts";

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
        "Your Free account includes 1 saved search to jump back to these filters in one click. Full access adds unlimited searches and daily arrival alerts.",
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

  test("shows the existing Full first-save prompt for 1 to 5 results while still hiding at 0 results and for non-Full thin results", () => {
    for (const resultCount of [1, 4, 5]) {
      const prompt = resolveFirstSavePrompt({
        ...baseInput,
        viewer: "full",
        resultCount,
        isThinOrZeroResults: true,
      });

      expect(prompt?.tier).toBe("full");
      expect(prompt?.heading).toBe("Save this search for daily arrival alerts");
    }

    expect(
      resolveFirstSavePrompt({
        ...baseInput,
        viewer: "full",
        resultCount: 0,
        isThinOrZeroResults: true,
      }),
    ).toBeNull();

    expect(
      resolveFirstSavePrompt({
        ...baseInput,
        viewer: "free",
        resultCount: 4,
        isThinOrZeroResults: true,
      }),
    ).toBeNull();

    expect(
      resolveFirstSavePrompt({
        ...baseInput,
        viewer: "lite",
        resultCount: 4,
        isThinOrZeroResults: true,
      }),
    ).toBeNull();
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
        "Free accounts save 1 search without alerts. Start a 7\u2011day free trial (for first\u2011time subscribers) for daily email or Discord arrival alerts.",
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
        "Revisit these filters anytime from Saved searches. Get full access for daily arrival alerts.",
      editHref: "/settings/searches",
      editLabel: "Manage saved searches",
    });
  });
});

describe("buildSaveOutcomeNotice", () => {
  test("says where a saved search is and how to rename it, and mentions alerts quietly", () => {
    const free = buildSaveOutcomeNotice({
      outcome: "saved",
      id: "s1",
      name: "Civic",
      tier: "free",
    });

    expect(free.heading).toBe('Saved "Civic"');
    expect(free.description).toContain("rename");
    expect(free.description).toContain("alerts come with full access");
    expect(free.link).toEqual({ href: "/saved-searches/s1/edit", label: "Rename" });

    const full = buildSaveOutcomeNotice({
      outcome: "saved",
      id: "s1",
      name: "Civic",
      tier: "full",
    });

    expect(full.description).toContain("Alerts are off");
    expect(full.link?.href).toBe("/saved-searches/s1/edit?focus=alerts");
  });

  test("says when nothing was saved, and offers another try only when that helps", () => {
    expect(
      buildSaveOutcomeNotice({ outcome: "already_saved", id: "s1", name: "Civic", tier: "free" })
        .description,
    ).toContain("Nothing was added");
    expect(buildSaveOutcomeNotice({ outcome: "limit" }).link).not.toBeNull();
    expect(
      buildSaveOutcomeNotice({ outcome: "failed", status: 503, message: "Later." }),
    ).toMatchObject({ description: "Later.", link: null });
  });
});
