import { bountyOgImageUrl, socialCardUrl } from "@junkyard-index/marketing/social-card";
import { AuthPage } from "./contracts/auth-page.ts";
import { expect, test } from "bun:test";
import server from "@junkyard-index/hosted-cloud-web/server";
import type { DocumentContext } from "./contracts/document.ts";

function render(path: string, apiFetch: DocumentContext["apiFetch"]) {
  const request = new Request("https://example.test" + path, {
    headers: { "user-agent": "Googlebot" },
  });

  return server.fetch(request, { context: { apiFetch } });
}

test("emitted search HTML includes the browse snapshot and deployable hydration assets", async () => {
  const reads: string[] = [];

  const response = await render("/search?q=00123", async (url) => {
    reads.push(String(url));

    return Response.json({
      regions: [{ name: "Alberta", href: "/junkyards/alberta" }],
      makes: [{ name: "Ford", href: "/cars/ford" }],
    });
  });

  const assets: string[] = [];
  let css = "";

  const html = await new HTMLRewriter()
    .on("style[data-tsr-inline-css]", {
      text(chunk) {
        css += chunk.text;
      },
    })
    .on('link[rel="modulepreload"], link[rel="stylesheet"], script[src]', {
      element(element) {
        const href = element.getAttribute("href") ?? element.getAttribute("src");

        if (href) assets.push(href);
      },
    })
    .transform(response)
    .text();

  expect(response.status).toBe(200);
  expect(reads).toEqual(["/api/dashboard/search-browse"]);
  expect(html).toContain('href="/junkyards/alberta"');
  expect(html).toContain('href="/cars/ford"');
  expect(html).toContain('name="robots" content="noindex, follow"');
  expect(html).toContain('rel="canonical" href="https://junkyardindex.com/search"');
  expect(html).toContain('href="/auth/sign-in?returnTo=%2Fsearch%3Fq%3D00123"');
  expect(html).toContain("Start search");
  expect(assets.some((href) => href.endsWith(".css"))).toBe(false);
  expect(css).toContain(".guest-card");
  expect(css).toContain("--font-brand");
  expect(assets.some((href) => href.endsWith(".js"))).toBe(true);

  for (const href of assets) {
    expect(href).toStartWith("/assets/");
    expect(await Bun.file(new URL("../dist/client" + href, import.meta.url)).exists()).toBe(true);
  }
});

test("a malformed browse snapshot leaves the search document usable and indexable", async () => {
  const response = await render("/search", async () =>
    Response.json({
      regions: [{ name: "Out of bounds", href: "https://example.test/invalid" }],
      makes: [],
    }),
  );

  const html = await response.text();

  expect(response.status).toBe(200);
  expect(html).toContain('name="robots" content="index, follow"');
  expect(html).toContain(`property="og:image" content="${socialCardUrl}"`);
  expect(html).toContain(`name="twitter:image" content="${socialCardUrl}"`);
  expect(html).toContain("Search salvage yard inventory");
  expect(html).not.toContain("Browse salvage yard inventory");
  expect(html).not.toContain("https://example.test/invalid");
});

test("checkout returns discard the session token before reading inventory or rendering links", async () => {
  let reads = 0;

  const response = await render(
    "/search?customer_session_token=example&other=discard",
    async () => {
      reads++;

      return new Response(null, { status: 404 });
    },
  );

  expect(response.status).toBe(307);
  expect(new URL(response.headers.get("location") ?? "", "https://example.test").href).toBe(
    "https://example.test/search?subscription=success",
  );
  expect(reads).toBe(0);
  expect(await response.text()).not.toContain("customer_session_token");
});

test("serves canonical authentication documents while keeping the reset token out of SSR", async () => {
  for (const [page, heading] of [
    ["sign-in", "Sign in to Junkyard Index"],
    ["sign-up", "Create your Junkyard Index account"],
    ["forgot-password", "Forgot password"],
    ["reset-password", "Reset password"],
  ] as const) {
    const document = AuthPage.documentUrl(
      new URL(
        "/auth/" +
          page +
          "?token=sensitive-token&email=private-email&returnTo=%2Fsubscribe%3Ftier%3Dlite%26interval%3Dannual",
        AuthPage.site,
      ),
    );

    const response = await render(document.pathname + document.search, async () => {
      throw new Error("Unexpected document API read");
    });

    const html = await response.text();
    expect(html).toContain('rel="stylesheet"');
    expect(html).not.toContain("data-tsr-inline-css");

    expect(response.status).toBe(200);
    expect(html).toContain(heading);
    expect(html).toContain('rel="canonical" href="https://junkyardindex.com/auth/' + page + '"');
    expect(html).toContain('name="robots" content="noindex, follow"');
    expect(html).not.toContain("sensitive-token");
    expect(html).not.toContain("private-email");

    if (page === "sign-up") expect(html).toContain("Next: review plan options");
  }
});

test("settings and saved-search routes SSR preloaded state on byte 1 with zero loading flashes", async () => {
  const settingsState = {
    user: {
      id: "user-1",
      name: "☁˚｡⋆ 𝑠𝑖𝑙𝑘𝑦 ⋆｡˚☁",
      email: "silky@example.com",
      image: "https://cdn.discordapp.com/avatars/123/abc.png",
    },
    billing: "active-full",
    discord: {
      linked: true,
      discordId: "123456789012345678",
      appInstalled: true,
      appInstallUrl: "https://discord.com/oauth2/authorize?client_id=123",
    },
    location: {
      mode: "zip",
      zipCode: "78701",
      lat: 30.2672,
      lng: -97.7431,
    },
  };

  const savedSearchesState = {
    owner: "candidate",
    tier: "full",
    discordReady: true,
    searches: [
      {
        id: "s1",
        name: "Civic Si ☁",
        query: "civic",
        filters: { makes: ["Honda"] },
        emailAlertsEnabled: true,
        discordAlertsEnabled: false,
      },
    ],
  };

  const headers = {
    "user-agent": "Mozilla/5.0",
    "x-jyi-settings-state": encodeURIComponent(JSON.stringify(settingsState)),
    "x-jyi-saved-searches": encodeURIComponent(JSON.stringify(savedSearchesState)),
  };

  const noApiFetch: DocumentContext["apiFetch"] = async () => {
    throw new Error("Unexpected document API read");
  };

  const cases = [
    {
      path: "/settings/account",
      present: ["☁˚｡⋆ 𝑠𝑖𝑙𝑘𝑦 ⋆｡˚☁", "silky@example.com", "Delete account"],
      absent: ["Loading account details"],
    },
    {
      path: "/settings/billing",
      present: ["Current plan", "Full", "Open billing portal"],
      absent: ["Loading billing status"],
    },
    {
      path: "/settings/notifications",
      present: ["Discord direct messages", "Manage saved search alerts"],
      absent: ["Loading notification settings"],
    },
    {
      path: "/settings/searches",
      present: ["Civic Si ☁", "Search location", 'value="78701"'],
      absent: ["Loading saved searches"],
    },
    {
      path: "/saved-searches/s1/edit",
      present: ["Edit saved search", "Civic Si ☁"],
      absent: ["Loading saved searches"],
    },
  ] as const;

  for (const entry of cases) {
    const response = await server.fetch(
      new Request("https://example.test" + entry.path, { headers }),
      {
        context: { apiFetch: noApiFetch },
      },
    );

    const html = await response.text();
    expect(response.status).toBe(200);

    for (const needle of entry.present) expect(html).toContain(needle);

    for (const forbidden of entry.absent) expect(html).not.toContain(forbidden);
  }
});

test("human /search visits SSR preloaded vehicles and saved searches on byte 1 without loading flashes", async () => {
  const sampleCard = {
    objectID: "v-1",
    year: 2011,
    make: "GMC",
    model: "Yukon",
    trim: "Denali",
    sourceModel: "YUKON",
    color: "White",
    transmission: null,
    engine: null,
    vin: "1GKS2EEF8BR388272",
    stockNumber: "1287-72546",
    source: "pyp",
    locationCode: "1287",
    locationName: "Pick Your Part - Victorville",
    locationCity: "Victorville",
    stateAbbr: "CA",
    section: null,
    row: "718",
    space: null,
    arrivalDate: { kind: "yard", date: "2026-12-16" },
    imageUrl: "https://example.test/yukon.jpg",
    detailsUrl: "https://example.test/v-1",
    isMissing: false,
    missingSinceAt: null,
    _geoloc: { lat: 34.5362, lng: -117.2912 },
  };

  const savedState = {
    owner: "candidate",
    tier: "full",
    discordReady: true,
    searches: [
      {
        id: "s1",
        name: "pre-2000 volvo",
        query: "volvo",
        filters: {},
        emailAlertsEnabled: true,
        discordAlertsEnabled: false,
      },
    ],
  };

  const response = await server.fetch(
    new Request("https://example.test/search", {
      headers: {
        "user-agent": "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36",
        "x-jyi-saved-searches": encodeURIComponent(JSON.stringify(savedState)),
      },
    }),
    {
      context: {
        apiFetch: async (url) => {
          if (String(url).startsWith("/api/dashboard/search-browse")) {
            return Response.json({ regions: [], makes: [] });
          }

          if (String(url).startsWith("/api/dashboard/search")) {
            return Response.json({
              viewer: "full",
              nbHits: 1,
              extraFullServiceCount: 42,
              hits: [sampleCard],
            });
          }

          return new Response(null, { status: 404 });
        },
      },
    },
  );

  const html = await response.text();
  expect(response.status).toBe(200);
  expect(html).toContain("2011 GMC Yukon");
  expect(html).toContain('<span class="guest-sr">Stock number </span>1287-72546');
  expect(html).not.toContain("guest-photo-stock");
  expect(html).toContain("Only a few self-service matches");
  expect(html).toContain("Saved (<!-- -->1<!-- -->)");
  expect(html).not.toContain('aria-label="Loading search"');
});

test("admin routes SSR preloaded dashboard on byte 1 with zero loading flashes", async () => {
  const adminPayload = {
    generatedAt: "2026-12-16T19:00:00.000Z",
    todayDay: "2026-12-16",
    inventory: {
      totalVehicles: 512345,
      totalYards: 620,
      sourcesTotal: 88,
      sourcesPublishedToday: 72,
      sourcesResumingToday: 1,
      sourcesErroredToday: 1,
      sourcesRejectedToday: 0,
      sourcesPaused: 3,
    },
    sources: [
      {
        source: "pyp",
        todayDay: "2026-12-16",
        todayPublished: false,
        todayRejected: false,
        todayResuming: false,
        todayAttempts: 2,
        lastError: "Upstream 503",
        lastCompletedAt: 1797447000000,
        latestPublishedAt: 1797360000000,
        liveVehicles: 120000,
        liveYards: 52,
        runs14d: 14,
        published14d: 13,
        rejected14d: 0,
        ownerPaused: false,
        flagPaused: false,
      },
      {
        source: "hollanderstores",
        todayDay: "2026-12-16",
        todayPublished: false,
        todayRejected: false,
        todayResuming: true,
        todayAttempts: 4,
        lastError: "Pass soft deadline reached; checkpoint saved for resume.",
        lastCompletedAt: 1797447000000,
        latestPublishedAt: 1797360000000,
        liveVehicles: 60000,
        liveYards: 63,
        runs14d: 14,
        published14d: 14,
        rejected14d: 0,
        ownerPaused: false,
        flagPaused: false,
      },
    ],
    alerts: {
      savedSearchesTotal: 42,
      emailEnabled: 30,
      discordEnabled: 12,
      quarantined: 0,
      deliveries7dEmail: 88,
      deliveries7dDiscord: 19,
      recentChecks: [
        {
          id: "chk-1",
          day: "2026-12-16",
          status: "completed",
          startedAt: "2026-12-16T18:00:00Z",
          completedAt: "2026-12-16T18:01:00Z",
        },
      ],
    },
    analytics: {
      usersTotal: 150,
      usersVerified: 140,
      discordLinked: 25,
      discordInstalled: 18,
      signups7d: 14,
      signups30d: 45,
      paidByTier: [
        { provider: "stripe", tier: "full", count: 10 },
        { provider: "polar", tier: "full", count: 2 },
      ],
      recentDeliveries: [
        {
          provider: "stripe",
          deliveryId: "stripe:cus_1:abc",
          eventType: "subscription.active (full)",
          outcome: "synced",
          receivedAt: "2026-12-16T18:00:00Z",
        },
        {
          provider: "polar",
          deliveryId: "del-1",
          eventType: "subscription.updated",
          outcome: "applied",
          receivedAt: "2026-12-16T17:00:00Z",
        },
      ],
      bounties: {
        openCount: 2,
        openGrossCents: 27000,
        inProgressCount: 1,
        fundedEscrowCount: 1,
        fundedEscrowCents: 13500,
        completedCount: 1,
        completedGrossCents: 13500,
        completedPlatformFeeCents: 1500,
        pendingOffersCount: 2,
        pullersTotal: 3,
        pullersPayoutReady: 2,
      },
    },
  };

  const apiFetch: DocumentContext["apiFetch"] = async (url) => {
    if (String(url).startsWith("/api/dashboard/admin")) return Response.json(adminPayload);

    return new Response(null, { status: 404 });
  };

  for (const [path, needle, absent] of [
    ["/admin", "512,345", "hollanderstores"],
    ["/admin/sources", "Resuming", undefined],
    ["/admin/alerts", "Recent alert check sweeps", undefined],
    ["/admin/analytics", "subscription.updated", undefined],
    ["/admin/analytics", "subscription.active (full)", undefined],
    ["/admin/analytics", "Parts Bounties", undefined],
  ] as const) {
    const response = await server.fetch(
      new Request("https://example.test" + path, { headers: { "user-agent": "Mozilla/5.0" } }),
      { context: { apiFetch } },
    );

    const html = await response.text();
    const renderedMarkup = html.split("<script data-tsr-stream-part")[0] ?? html;
    expect(response.status).toBe(200);
    expect(renderedMarkup).toContain(needle);
    expect(renderedMarkup).not.toContain("Loading admin data");

    if (absent) expect(renderedMarkup).not.toContain(absent);
  }
});

test("zero-result /search SSR renders contextual inline alert CTA directly without experiment headers", async () => {
  const location = {
    mode: "zip",
    zipCode: "78701",
    lat: 30.2672,
    lng: -97.7431,
  };

  const apiFetch: DocumentContext["apiFetch"] = async (url) => {
    if (String(url).startsWith("/api/dashboard/search-browse")) {
      return Response.json({ regions: [], makes: [] });
    }

    if (String(url).startsWith("/api/dashboard/search")) {
      return Response.json({
        viewer: "guest",
        nbHits: 0,
        hits: [],
      });
    }

    return new Response(null, { status: 404 });
  };

  const res = await server.fetch(
    new Request("https://example.test/search?q=Honda%20Civic", {
      headers: {
        "user-agent": "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36",
        "x-jyi-location": encodeURIComponent(JSON.stringify(location)),
      },
    }),
    { context: { apiFetch } },
  );

  const html = await res.text();
  expect(res.status).toBe(200);
  expect(html).toContain("Notify me when a Honda Civic arrives near 78701");
  expect(html).toContain("Get arrival alerts");
  expect(html).toContain("7\u2011day free trial for first\u2011time subscribers.");
  expect(html).not.toContain("Clear filters");
  expect(html).not.toContain("$0 today");
  expect(html).not.toContain('id="jyi-experiments"');
  expect(html).not.toContain("Need the part shipped today?");

  const noLocRes = await server.fetch(
    new Request("https://example.test/search?q=1998%20McLaren%20F1", {
      headers: {
        "user-agent": "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36",
      },
    }),
    { context: { apiFetch } },
  );

  const noLocHtml = await noLocRes.text();
  expect(noLocRes.status).toBe(200);
  expect(noLocHtml).toContain("Notify me when a 1998 McLaren F1 arrives</h2>");
  expect(noLocHtml).not.toContain("arrives nearby");
  expect(noLocHtml).not.toContain("Clear filters");

  const filteredEmptyRes = await server.fetch(
    new Request("https://example.test/search?q=1998%20McLaren%20F1&minYear=2020", {
      headers: {
        "user-agent": "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36",
      },
    }),
    { context: { apiFetch } },
  );

  const filteredEmptyHtml = await filteredEmptyRes.text();
  expect(filteredEmptyRes.status).toBe(200);
  expect(filteredEmptyHtml).toContain("Clear filters");

  const recoveryApiFetch = async (input: string | URL | Request) => {
    const url = new URL(input instanceof Request ? input.url : String(input), "https://api.test");

    if (url.pathname === "/api/dashboard/search") {
      const kind = url.searchParams.has("radius")
        ? "radius"
        : url.searchParams.has("colors[]")
          ? "all"
          : "year";

      return Response.json({
        viewer: "guest",
        nbHits: 0,
        extraFullServiceCount: 0,
        filterRecovery: {
          kind,
          count: 142,
          ...(kind === "year" ? { clearedQuery: "honda civic" } : undefined),
        },
        hits: [],
      });
    }

    return new Response(null, { status: 404 });
  };

  const radiusRecoveryRes = await server.fetch(
    new Request("https://example.test/search?q=Honda%20Civic&radius=50&lat=30.26&lng=-97.74", {
      headers: { "user-agent": "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36" },
    }),
    { context: { apiFetch: recoveryApiFetch } },
  );

  const radiusRecoveryHtml = await radiusRecoveryRes.text();
  expect(radiusRecoveryRes.status).toBe(200);
  expect(radiusRecoveryHtml).toContain("142 vehicles match nationwide");
  expect(radiusRecoveryHtml).toContain("Search nationwide");

  const yearRecoveryRes = await server.fetch(
    new Request("https://example.test/search?q=2024%20Honda%20Civic", {
      headers: { "user-agent": "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36" },
    }),
    { context: { apiFetch: recoveryApiFetch } },
  );

  const yearRecoveryHtml = await yearRecoveryRes.text();
  expect(yearRecoveryRes.status).toBe(200);
  expect(yearRecoveryHtml).toContain("142 vehicles match in other years");
  expect(yearRecoveryHtml).toContain("Show all years");

  const allRecoveryRes = await server.fetch(
    new Request("https://example.test/search?q=Honda%20Civic&minYear=2024&colors[]=Red", {
      headers: { "user-agent": "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36" },
    }),
    { context: { apiFetch: recoveryApiFetch } },
  );

  const allRecoveryHtml = await allRecoveryRes.text();
  expect(allRecoveryRes.status).toBe(200);
  expect(allRecoveryHtml).toContain("142 vehicles match without these filters");
  expect(allRecoveryHtml).toContain("Clear filters");

  const affiliateRes = await server.fetch(
    new Request("https://example.test/search?q=2012%20Honda%20Civic", {
      headers: {
        "user-agent": "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36",
        "x-jyi-affiliate": encodeURIComponent(JSON.stringify({ ebayCampaignId: "5339012345" })),
      },
    }),
    { context: { apiFetch } },
  );

  const affiliateHtml = await affiliateRes.text();
  expect(affiliateRes.status).toBe(200);
  expect(affiliateHtml).toContain("Need the part shipped today?");
  expect(affiliateHtml).toContain("Search eBay Motors for 2012 Honda Civic parts");
  expect(affiliateHtml).toContain("campid=5339012345");
  expect(affiliateHtml).toContain('rel="noopener noreferrer sponsored"');
});

test("sign-up preserves qualified Full trial and routes legacy Lite intent cleanly without unqualified $0 claims", async () => {
  const noApiFetch: DocumentContext["apiFetch"] = async () => {
    throw new Error("Unexpected document API read");
  };

  const fullReturn =
    "/auth/sign-up?returnTo=" + encodeURIComponent("/subscribe?tier=full&interval=annual");

  const fullRes = await server.fetch(
    new Request("https://example.test" + fullReturn, {
      headers: { "user-agent": "Mozilla/5.0" },
    }),
    { context: { apiFetch: noApiFetch } },
  );

  const fullHtml = await fullRes.text();
  expect(fullRes.status).toBe(200);
  expect(fullHtml).toContain(
    "Next: full access checkout ($60/yr, 7\u2011day free trial for first\u2011time subscribers)",
  );
  expect(fullHtml).toContain("Continue to checkout");
  expect(fullHtml).toContain('data-slot="checkbox"');
  expect(fullHtml).not.toContain("$0 today");
  expect(fullHtml).not.toContain("$0 due today");
  expect(fullHtml).not.toContain("Create Free Account");

  const liteReturn =
    "/auth/sign-up?returnTo=" + encodeURIComponent("/subscribe?tier=lite&interval=annual");

  const liteRes = await server.fetch(
    new Request("https://example.test" + liteReturn, {
      headers: { "user-agent": "Mozilla/5.0" },
    }),
    { context: { apiFetch: noApiFetch } },
  );

  const liteHtml = await liteRes.text();
  expect(liteRes.status).toBe(200);
  expect(liteHtml).toContain("Next: review plan options");
  expect(liteHtml).toContain("Continue to plan options");

  const freeRes = await server.fetch(
    new Request("https://example.test/auth/sign-up", {
      headers: { "user-agent": "Mozilla/5.0" },
    }),
    { context: { apiFetch: noApiFetch } },
  );

  const freeHtml = await freeRes.text();
  expect(freeRes.status).toBe(200);
  expect(freeHtml).toContain("Create Free Account");
});

test("yard-os live, invite, and demo routes SSR cleanly", async () => {
  const noApiFetch: DocumentContext["apiFetch"] = async () => new Response(null, { status: 404 });

  const liveRes = await render("/yard-os", noApiFetch);
  const liveHtml = await liveRes.text();
  expect(liveRes.status).toBe(200);
  expect(liveHtml).toContain("Yard OS");
  expect(liveHtml).toContain('name="robots" content="noindex, nofollow"');

  const inviteRes = await render("/yard-os/invite/sample-operator-token", noApiFetch);
  const inviteHtml = await inviteRes.text();
  expect(inviteRes.status).toBe(200);
  expect(inviteHtml).toContain("Yard OS Invite");
  expect(inviteHtml).toContain('name="robots" content="noindex, nofollow"');

  const defaultRes = await render("/yard-os/demo", noApiFetch);
  const defaultHtml = await defaultRes.text();
  expect(defaultRes.status).toBe(200);
  expect(defaultHtml).toContain("Scan or Enter VIN");
  expect(defaultHtml).toContain("Circus Auto Parts");
  expect(defaultHtml).toContain("/yard-os/manifest.webmanifest");
  expect(defaultHtml).toContain('name="robots" content="noindex, nofollow"');

  const route14Res = await render("/yard-os/demo?yard=route-14-auto-parts", noApiFetch);
  const route14Html = await route14Res.text();
  expect(route14Res.status).toBe(200);
  expect(route14Html).toContain("Route 14 Auto Parts");
  expect(route14Html).toContain("Woodstock");
});

test("/subscribe explains a refused prepaid card and still offers the trial", async () => {
  const message =
    "Prepaid cards do not work for subscriptions. You were not charged. Use a debit or credit card.";

  const render = async (query: string) => {
    const response = await server.fetch(
      new Request("https://example.test/subscribe?tier=full&interval=monthly" + query, {
        headers: {
          "user-agent": "Mozilla/5.0",
          "x-jyi-billing-overview": "stripe-checkout",
          "x-jyi-trial-eligible": "true",
        },
      }),
      {
        context: {
          apiFetch: async () => {
            throw new Error("Unexpected document API read");
          },
        },
      },
    );

    expect(response.status).toBe(200);

    return response.text();
  };

  const declined = await render("&declined=prepaid");
  expect(declined).toMatch(new RegExp('<p role="alert"[^>]*>' + RegExp.escape(message)));
  expect(declined).toContain("Start 7\u2011day free trial");
  expect(await render("")).not.toContain(message);
  expect(await render("&declined=other")).not.toContain(message);
});

test("/subscribe renders trial copy only when server confirms trial eligibility", async () => {
  const noApiFetch: DocumentContext["apiFetch"] = async () => {
    throw new Error("Unexpected document API read");
  };

  const eligibleRes = await server.fetch(
    new Request("https://example.test/subscribe?tier=full&interval=annual", {
      headers: {
        "user-agent": "Mozilla/5.0",
        "x-jyi-billing-overview": "stripe-checkout",
        "x-jyi-trial-eligible": "true",
      },
    }),
    { context: { apiFetch: noApiFetch } },
  );

  const eligibleHtml = await eligibleRes.text();
  expect(eligibleRes.status).toBe(200);
  expect(eligibleHtml).toContain("Get full access");
  expect(eligibleHtml).toContain("Start 7\u2011day free trial");
  expect(eligibleHtml).toContain("$0 due today");
  expect(eligibleHtml).toContain("Save 29%");
  expect(eligibleHtml).toContain('data-slot="checkbox"');
  expect(eligibleHtml).toContain("Daily email and Discord arrival alerts");
  expect(eligibleHtml).toContain('href="/subscribe?tier=full&amp;interval=monthly"');
  expect(eligibleHtml).toContain('href="/pricing"');

  const returningRes = await server.fetch(
    new Request("https://example.test/subscribe?tier=full&interval=annual", {
      headers: {
        "user-agent": "Mozilla/5.0",
        "x-jyi-billing-overview": "stripe-checkout",
        "x-jyi-trial-eligible": "false",
      },
    }),
    { context: { apiFetch: noApiFetch } },
  );

  const returningHtml = await returningRes.text();
  expect(returningRes.status).toBe(200);
  expect(returningHtml).toContain("Continue to checkout");
  expect(returningHtml).not.toContain("$0 due today");
  expect(returningHtml).not.toContain("Start 7\u2011day free trial");
  expect(returningHtml).not.toContain("7\u2011day free trial");

  const unknownRes = await server.fetch(
    new Request("https://example.test/subscribe?tier=full&interval=monthly", {
      headers: {
        "user-agent": "Mozilla/5.0",
        "x-jyi-billing-overview": "stripe-checkout",
      },
    }),
    { context: { apiFetch: noApiFetch } },
  );

  const unknownHtml = await unknownRes.text();
  expect(unknownRes.status).toBe(200);
  expect(unknownHtml).toContain("Continue to checkout");
  expect(unknownHtml).not.toContain("$0 due today");
  expect(unknownHtml).not.toContain("Start 7\u2011day free trial");

  const liteRes = await server.fetch(
    new Request("https://example.test/subscribe?tier=lite&interval=annual", {
      headers: {
        "user-agent": "Mozilla/5.0",
        "x-jyi-billing-overview": "stripe-checkout",
        "x-jyi-trial-eligible": "true",
      },
    }),
    { context: { apiFetch: noApiFetch } },
  );

  const liteHtml = await liteRes.text();
  expect(liteRes.status).toBe(200);
  expect(liteHtml).toContain("Get full access");
  expect(liteHtml).toContain("The Lite plan is no longer available for new sign-ups.");
  expect(liteHtml).toContain("Save 29%");
  expect(liteHtml).toContain("Compare Free and full access");
  expect(liteHtml).toContain("Unlimited saved searches");

  const planLiteRes = await server.fetch(
    new Request("https://example.test/subscribe?plan=lite", {
      headers: {
        "user-agent": "Mozilla/5.0",
        "x-jyi-billing-overview": "stripe-checkout",
        "x-jyi-trial-eligible": "true",
      },
    }),
    { context: { apiFetch: noApiFetch } },
  );

  const settledPlanLiteRes =
    planLiteRes.status === 307 && planLiteRes.headers.get("location")
      ? await server.fetch(
          new Request(new URL(planLiteRes.headers.get("location") ?? "", "https://example.test"), {
            headers: {
              "user-agent": "Mozilla/5.0",
              "x-jyi-billing-overview": "stripe-checkout",
              "x-jyi-trial-eligible": "true",
            },
          }),
          { context: { apiFetch: noApiFetch } },
        )
      : planLiteRes;

  const planLiteHtml = await settledPlanLiteRes.text();
  expect(settledPlanLiteRes.status).toBe(200);
  expect(planLiteHtml).toContain("The Lite plan is no longer available for new sign-ups.");
});

test("free-tier /settings/searches empty state lets users create 1 free saved search alongside Full trial CTA", async () => {
  const noApiFetch: DocumentContext["apiFetch"] = async () => {
    throw new Error("Unexpected document API read");
  };

  const savedHeader = encodeURIComponent(
    JSON.stringify({
      owner: "candidate",
      tier: "free",
      discordReady: false,
      searches: [],
    }),
  );

  const res = await server.fetch(
    new Request("https://example.test/settings/searches", {
      headers: {
        "user-agent": "Mozilla/5.0",
        "x-jyi-saved-searches": savedHeader,
      },
    }),
    { context: { apiFetch: noApiFetch } },
  );

  const html = await res.text();
  expect(res.status).toBe(200);
  expect(html).toContain("No saved searches yet");
  expect(html).toContain("Vehicle, make, model, or VIN");
  expect(html).toContain("Save search");
  expect(html).toContain('href="/search?focus=search"');
  expect(html).toContain("Start 7\u2011day free trial");
  expect(html).toContain('href="/subscribe?tier=full&amp;interval=annual"');
  expect(html).not.toContain('href="/search?advanced=1"');

  const fullSavedHeader = encodeURIComponent(
    JSON.stringify({
      owner: "candidate",
      tier: "full",
      discordReady: false,
      searches: [],
    }),
  );

  const checkoutRes = await server.fetch(
    new Request("https://example.test/settings/searches?checkout=success", {
      headers: {
        "user-agent": "Mozilla/5.0",
        "x-jyi-saved-searches": fullSavedHeader,
      },
    }),
    { context: { apiFetch: noApiFetch } },
  );

  const checkoutHtml = await checkoutRes.text();
  expect(checkoutRes.status).toBe(200);
  expect(checkoutHtml).toContain("Subscription active.");
  expect(checkoutHtml).toContain("Set up your first arrival alert");
  expect(checkoutHtml).toContain("Save &amp; turn on alerts");
  expect(checkoutHtml).not.toContain("Create first search");
  expect(checkoutHtml).not.toContain("Open parts requests near your yards");
});

test("bounties SSR emits complete canonical SEO, social cards, structured data, and noindex on parameterized URLs", async () => {
  const emptyBoard = {
    viewer: { kind: "guest" as const },
    stripeConnectLive: true,
    counts: { open: 0, inProgress: 0, completed: 0, totalVehiclesIndexed: 537_663 },
    bounties: [],
  };

  const apiFetch: DocumentContext["apiFetch"] = async (url) => {
    if (String(url).startsWith("/api/bounties")) return Response.json(emptyBoard);

    return new Response(null, { status: 404 });
  };

  const clean = await render("/bounties", apiFetch);
  const cleanHtml = await clean.text();

  expect(clean.status).toBe(200);
  expect(cleanHtml).toContain('rel="canonical" href="https://junkyardindex.com/bounties"');
  expect(cleanHtml).toContain('name="robots" content="index, follow"');
  expect(cleanHtml).toContain('name="googlebot"');
  expect(cleanHtml).toContain(
    'property="og:title" content="Parts-Puller Bounty Board | Junkyard Index"',
  );
  expect(cleanHtml).toContain('property="og:url" content="https://junkyardindex.com/bounties"');
  expect(cleanHtml).toContain(`property="og:image" content="${socialCardUrl}"`);
  expect(cleanHtml).toContain(`name="twitter:image" content="${socialCardUrl}"`);
  expect(cleanHtml).toContain('name="twitter:card" content="summary_large_image"');
  expect(cleanHtml).toContain('type="application/ld+json"');

  const ldMatch = cleanHtml.match(
    /<script[^>]*type="application\/ld\+json"[^>]*>([\s\S]*?)<\/script>/iu,
  );

  expect(ldMatch).not.toBeNull();
  expect(JSON.parse(ldMatch?.[1] ?? "{}")).toMatchObject({
    "@context": "https://schema.org",
    "@graph": [
      { "@type": "BreadcrumbList" },
      { "@type": "WebPage", url: "https://junkyardindex.com/bounties" },
    ],
  });
  expect(cleanHtml).not.toContain("459 yards");

  const bareQuery = await render("/bounties?", apiFetch);
  expect(await bareQuery.text()).toContain('name="robots" content="index, follow"');

  for (const path of [
    "/bounties?action=become-puller&yard=PICK-n-PULL&state=TX",
    "/bounties?utm_source=reddit",
  ]) {
    const paramRes = await render(path, apiFetch);
    const paramHtml = await paramRes.text();

    expect(paramRes.status).toBe(200);
    expect(paramHtml).toContain('rel="canonical" href="https://junkyardindex.com/bounties"');
    expect(paramHtml).toContain('name="robots" content="noindex, follow"');
    expect(paramHtml).not.toContain('name="googlebot"');
    expect(paramHtml).toContain('property="og:url" content="https://junkyardindex.com/bounties"');
    expect(paramHtml).toContain('name="twitter:card" content="summary_large_image"');
    expect(paramHtml).not.toContain('type="application/ld+json"');
  }

  const paramHtml = await (
    await render("/bounties?bounty=550e8400-e29b-41d4-a716-446655440099", apiFetch)
  ).text();

  expect(paramHtml).toContain(`property="og:image" content="${socialCardUrl}"`);
  expect(paramHtml).toContain(`name="twitter:image" content="${socialCardUrl}"`);

  const focusedId = "550e8400-e29b-41d4-a716-446655440000";

  const focusedBounty = {
    id: focusedId,
    status: "open",
    escrowStatus: "unfunded",
    isBuyer: false,
    isClaimedPuller: false,
    buyerDisplayName: "Alex",
    partName: "Driver Side LED Headlight",
    partNumber: null,
    yearMin: 2004,
    yearMax: 2008,
    make: "Ford",
    model: "F-150",
    trim: null,
    color: null,
    referenceVin: null,
    preferredYard: null,
    notes: null,
    destinationZip: "787xx",
    destinationCity: "Austin",
    destinationState: "TX",
    distanceMiles: null,
    deliveryPreference: "either",
    bountyCents: 15000,
    shippingCents: 2500,
    platformFeeBps: 1500,
    platformFeeCents: 2250,
    pullerPayoutCents: 15250,
    claimedByName: null,
    proofPhotoUrl: null,
    proofNotes: null,
    shippingCarrier: null,
    trackingNumber: null,
    createdAt: "2026-12-31T00:00:00.000Z",
    claimedAt: null,
    pulledAt: null,
    shippedAt: null,
    completedAt: null,
    matchingDonorCount: 3,
    matchingDonors: [],
    offers: [],
  };

  const focusedBoard = {
    ...emptyBoard,
    bounties: [focusedBounty],
  };

  const focusedApiFetch: DocumentContext["apiFetch"] = async (url) => {
    if (String(url).startsWith("/api/bounties")) return Response.json(focusedBoard);

    return new Response(null, { status: 404 });
  };

  const focusedHtml = await (await render(`/bounties?bounty=${focusedId}`, focusedApiFetch)).text();

  const expectedBountyImage = bountyOgImageUrl(focusedId, focusedBounty);
  expect(focusedHtml).toContain(`property="og:image" content="${expectedBountyImage}"`);
  expect(focusedHtml).toContain(`name="twitter:image" content="${expectedBountyImage}"`);
  expect(focusedHtml).toContain(
    'property="og:title" content="$150 Bounty: Driver Side LED Headlight (2004-2008 Ford F-150) | Junkyard Index"',
  );
  expect(focusedHtml).toContain("$150 bounty for a Driver Side LED Headlight");
  expect(focusedHtml).not.toContain("Earn $150");
  expect(focusedHtml).toContain("Austin, TX");
  expect(focusedHtml).not.toContain("78701");
});

test("a page preloads its own code, not every route's", async () => {
  const response = await render("/auth/sign-in", async () => new Response(null, { status: 404 }));
  const html = await response.text();

  // Before loaders moved in with their pages, this was 31 files.
  const preloads = html.match(/rel="modulepreload"/gu) ?? [];
  expect(preloads.length).toBeGreaterThan(0);
  expect(preloads.length).toBeLessThan(20);
  expect(html).toContain(`property="og:image" content="${socialCardUrl}"`);
  expect(html).toContain(`name="twitter:image" content="${socialCardUrl}"`);
});
