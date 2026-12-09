import { describe, expect, test } from "bun:test";
import {
  ProviderLinkCheck,
  type FetchedPage,
  type LinkSample,
} from "./provider-link-check";

const VIN = "1HGCM82633A004352";
const OTHER_VIN = "1FTFW1ET9DFC10312";

const inventorySample: LinkSample = {
  source: "autorecycler",
  vin: VIN,
  stockNumber: "A12345",
  year: 2003,
  make: "Honda",
  model: "Accord",
  locationCode: "yard-1",
  locationName: "U Pull Yards Example",
  destination: {
    kind: "inventory",
    href: "https://ario.autorecycler.io/search?yard=1&inv=99",
  },
};

const manualSample: LinkSample = {
  ...inventorySample,
  source: "midway",
  destination: {
    kind: "manual-search",
    href: "https://midwayupull.com/inventory/ANY/ANY/?k=1&id=MO38&view=table",
  },
};

function page(
  overrides: Partial<Extract<FetchedPage, { kind: "page" }>> & {
    body: string;
  },
): Extract<FetchedPage, { kind: "page" }> {
  return {
    kind: "page",
    requestedUrl: inventorySample.destination.href,
    finalUrl: inventorySample.destination.href,
    status: 200,
    contentType: "text/html; charset=utf-8",
    challengeHeader: false,
    ...overrides,
  };
}

const filler =
  "Self service auto parts yard. Bring your tools, pull your parts, and save. ".repeat(
    12,
  );

describe("plain HTTP checks", () => {
  test("a vehicle page that names the vehicle's VIN and stock number passes", () => {
    const verdict = ProviderLinkCheck.classifyHttp(
      inventorySample,
      page({
        body: `<html><head><title>2003 Honda Accord | Stock A12345</title></head><body><h1>2003 Honda Accord</h1><p>VIN: ${VIN}</p><p>${filler}</p></body></html>`,
      }),
    );
    expect(verdict.outcome).toBe("pass");
    expect(verdict.evidence.matched).toEqual([
      "vin",
      "stock",
      "year-make-model",
    ]);
    expect(verdict.evidence.status).toBe(200);
  });

  test("a redirect to another site's generic homepage fails (the Ario case)", () => {
    const verdict = ProviderLinkCheck.classifyHttp(
      inventorySample,
      page({
        finalUrl: "https://upullyards.com/",
        body: `<html><head><title>U Pull Yards | Self Service Auto Parts</title></head><body><h1>Welcome to U Pull Yards</h1><p>${filler}</p></body></html>`,
      }),
    );
    expect(verdict).toMatchObject({
      outcome: "fail",
      reason: "generic_homepage",
      evidence: { finalUrl: "https://upullyards.com/", matched: [] },
    });
  });

  test("a redirect to the same site's homepage fails too", () => {
    const verdict = ProviderLinkCheck.classifyHttp(
      inventorySample,
      page({
        finalUrl: "https://ario.autorecycler.io/",
        body: `<html><head><title>Home</title></head><body>${filler}</body></html>`,
      }),
    );
    expect(verdict).toMatchObject({
      outcome: "fail",
      reason: "generic_homepage",
    });
  });

  test("a different site that is not its homepage is rendered, and fails if the vehicle never appears", () => {
    const parked = page({
      finalUrl: "https://parked-domain.example/landing?ref=1",
      body: `<html><head><title>This domain is for sale</title></head><body>${filler}</body></html>`,
    });
    expect(
      ProviderLinkCheck.classifyHttp(inventorySample, parked),
    ).toMatchObject({
      outcome: "needs_browser",
      reason: "off_site",
    });
    expect(
      ProviderLinkCheck.classifyBrowser(inventorySample, parked),
    ).toMatchObject({ outcome: "fail", reason: "off_site" });
  });

  test("a different site showing another vehicle fails without a browser", () => {
    const verdict = ProviderLinkCheck.classifyHttp(
      inventorySample,
      page({
        finalUrl: "https://other-yard.example/vehicle/9",
        body: `<html><body><h1>2013 Ford F-150</h1><p>${OTHER_VIN}</p></body></html>`,
      }),
    );
    expect(verdict).toMatchObject({ outcome: "fail", reason: "off_site" });
  });

  test("HTTP 404 and 410 fail", () => {
    for (const status of [404, 410]) {
      const verdict = ProviderLinkCheck.classifyHttp(
        inventorySample,
        page({
          status,
          body: `<html><head><title>Not Found</title></head><body><h1>Error</h1><p>${filler}</p></body></html>`,
        }),
      );
      expect(verdict).toMatchObject({
        outcome: "fail",
        reason: "http_status",
        evidence: { status },
      });
    }
  });

  test("a 5xx is rendered before it fails: only a browser that also gets one fails it", () => {
    for (const status of [500, 502]) {
      const error = page({ status, body: "<html><body>Error</body></html>" });
      expect(
        ProviderLinkCheck.classifyHttp(inventorySample, error),
      ).toMatchObject({ outcome: "needs_browser", reason: "server_error" });
      expect(
        ProviderLinkCheck.classifyBrowser(inventorySample, error),
      ).toMatchObject({
        outcome: "fail",
        reason: "http_status",
        evidence: { status },
      });
    }
  });

  test("URG's 500 cookie gate (Norb's, December 2026) needs a browser, which gets the vehicle page", () => {
    const urgSample: LinkSample = {
      ...inventorySample,
      source: "urgiis",
      vin: "1V2RR2CA3MC603461",
      stockNumber: "P22424",
      year: 2021,
      make: "Volkswagen",
      model: "Atlas",
      destination: {
        kind: "inventory",
        href: "https://norbsauto.com/parts/VOLKSWAGEN/ATLAS/P22424/2021",
      },
    };
    const href = urgSample.destination.href;
    const gate = page({
      requestedUrl: href,
      finalUrl: href,
      status: 500,
      body: `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex">
<title>Loading part details&hellip;</title>
<style>body{font-family:sans-serif;margin:3em;color:#333}</style>
</head>
<body>
<p>Loading part details&hellip;</p>
<script>
(function(){
  var d = new Date(); d.setTime(d.getTime() + 86400000);
  document.cookie = "urg_hv=1; expires=" + d.toUTCString() + "; path=/; SameSite=Lax";
  location.reload();
})();
</script>
<noscript>Enable JavaScript to view this part.</noscript>
</body>
</html>`,
    });
    expect(ProviderLinkCheck.classifyHttp(urgSample, gate)).toMatchObject({
      outcome: "needs_browser",
      reason: "server_error",
    });
    expect(
      ProviderLinkCheck.classifyBrowser(
        urgSample,
        page({
          requestedUrl: href,
          finalUrl: href,
          body: `<html><head><title>Used 2021 VOLKSWAGEN ATLAS P22424 - Norb's Auto Salvage</title></head><body><h1>Used 2021 VOLKSWAGEN ATLAS P22424</h1><table><tr><td>VIN</td><td>1V2RR2CA3MC603461</td></tr></table><p>${filler}</p></body></html>`,
        }),
      ),
    ).toMatchObject({ outcome: "pass", evidence: { matched: ["vin"] } });
  });

  test("a small 4xx page that is mostly script is a gate a browser may pass", () => {
    const gate = page({
      status: 404,
      body: `<html><head><title>Loading</title><script>document.cookie="x=1";location.reload();</script></head><body>Loading…</body></html>`,
    });
    expect(ProviderLinkCheck.classifyHttp(inventorySample, gate)).toMatchObject(
      { outcome: "needs_browser", reason: "script_gate" },
    );
    expect(
      ProviderLinkCheck.classifyBrowser(inventorySample, gate),
    ).toMatchObject({ outcome: "fail", reason: "http_status" });
  });

  test("a 200 page titled Page Not Found fails as a soft 404", () => {
    const verdict = ProviderLinkCheck.classifyHttp(
      inventorySample,
      page({
        body: `<html><head><title>Page Not Found - Example Yard</title></head><body><h1>Oops! That page can't be found.</h1><p>${filler}</p></body></html>`,
      }),
    );
    expect(verdict).toMatchObject({ outcome: "fail", reason: "soft_404" });
  });

  test("a server-rendered page for a different car fails as the wrong vehicle", () => {
    const verdict = ProviderLinkCheck.classifyHttp(
      inventorySample,
      page({
        body: `<html><head><title>2013 Ford F-150</title></head><body><h1>2013 Ford F-150</h1><p>VIN: ${OTHER_VIN}</p><p>Stock B99999</p><p>${filler}</p></body></html>`,
      }),
    );
    expect(verdict).toMatchObject({
      outcome: "fail",
      reason: "wrong_vehicle",
      evidence: { matched: [] },
    });
  });

  test("a client-rendered app shell without the vehicle needs a real browser", () => {
    const verdict = ProviderLinkCheck.classifyHttp(
      inventorySample,
      page({
        body: `<!doctype html><html><head><title>Ario</title><script src="/static/js/main.4f2a.js"></script></head><body><noscript>You need to enable JavaScript to run this app.</noscript><div id="root"></div></body></html>`,
      }),
    );
    expect(verdict).toMatchObject({
      outcome: "needs_browser",
      reason: "app_shell",
    });
  });

  test("a Cloudflare challenge needs a real browser", () => {
    const verdict = ProviderLinkCheck.classifyHttp(
      inventorySample,
      page({
        status: 403,
        challengeHeader: true,
        body: `<!DOCTYPE html><html><head><title>Just a moment...</title></head><body><div id="challenge-error-text">Enable JavaScript and cookies to continue</div><script src="/cdn-cgi/challenge-platform/h/g/orchestrate/chl_page/v1"></script></body></html>`,
      }),
    );
    expect(verdict).toMatchObject({
      outcome: "needs_browser",
      reason: "challenge",
    });
  });

  test("a timeout needs a real browser", () => {
    expect(
      ProviderLinkCheck.classifyHttp(inventorySample, {
        kind: "error",
        requestedUrl: inventorySample.destination.href,
        reason: "timeout",
        message: "The operation timed out.",
      }),
    ).toMatchObject({ outcome: "needs_browser", reason: "timeout" });
  });

  test("a 429, or a 503 busy page, is a throttle: a browser retries it once and stays inconclusive if throttled again", () => {
    // Shopify stores answer plain requests 429 (December 2026).
    const throttled = page({
      status: 429,
      body: "<html><head><title>Too many requests</title></head><body>You have sent too many requests. Try again soon.</body></html>",
    });
    const busy = page({
      status: 503,
      body: "<html><head><title>Busy</title></head><body>We are getting a lot of traffic right now. Please try again in a moment.</body></html>",
    });
    for (const throttle of [throttled, busy]) {
      expect(
        ProviderLinkCheck.classifyHttp(inventorySample, throttle),
      ).toMatchObject({ outcome: "needs_browser", reason: "rate_limited" });
      expect(
        ProviderLinkCheck.classifyBrowser(inventorySample, throttle),
      ).toMatchObject({ outcome: "inconclusive", reason: "rate_limited" });
    }
  });

  test("a redirect response a plain request cannot follow (no Location) needs a browser", () => {
    const redirect = page({
      status: 307,
      body: "<html><head><title>You are being redirected...</title></head><body>You are being redirected...</body></html>",
    });
    expect(
      ProviderLinkCheck.classifyHttp(inventorySample, redirect),
    ).toMatchObject({ outcome: "needs_browser", reason: "blocked" });
    expect(
      ProviderLinkCheck.classifyBrowser(inventorySample, redirect),
    ).toMatchObject({ outcome: "inconclusive", reason: "blocked" });
  });

  test("a yard search page on the same site passes a manual-search link", () => {
    const verdict = ProviderLinkCheck.classifyHttp(
      manualSample,
      page({
        requestedUrl: manualSample.destination.href,
        finalUrl: manualSample.destination.href,
        body: `<html><head><title>Inventory | Midway U-Pull</title></head><body><h1>Vehicle Inventory</h1><label>Make</label><select></select><label>Model</label><p>${filler}</p></body></html>`,
      }),
    );
    expect(verdict.outcome).toBe("pass");
  });

  test("a manual-search link redirected to the homepage fails", () => {
    const verdict = ProviderLinkCheck.classifyHttp(
      manualSample,
      page({
        requestedUrl: manualSample.destination.href,
        finalUrl: "https://midwayupull.com/",
        body: `<html><head><title>Midway U-Pull</title></head><body>Search our inventory. ${filler}</body></html>`,
      }),
    );
    expect(verdict).toMatchObject({
      outcome: "fail",
      reason: "generic_homepage",
    });
  });
});

describe("identifiers the link itself carries", () => {
  const rtpSample: LinkSample = {
    ...inventorySample,
    source: "rtp",
    vin: "1ZVBP8AM5D5266041",
    stockNumber: null,
    year: 1997,
    make: "Ferrari",
    model: "F355",
    destination: {
      kind: "inventory",
      href: "https://upullandsave.com/hebron-ky/rtp-pick-a-part/inventory/1997/Ferrari/F355/",
    },
  };
  const rtpPage = (body: string) =>
    page({
      requestedUrl: rtpSample.destination.href,
      finalUrl: rtpSample.destination.href,
      body,
    });

  test("a page that only prints the year, make and model from its URL is not evidence (RTP)", () => {
    const verdict = ProviderLinkCheck.classifyHttp(
      rtpSample,
      rtpPage(
        `<html><head><title>Used Auto Parts Inventory in Hebron, KY</title></head><body><h2>1997 Ferrari F355</h2><a>Search Again</a><p>${filler}</p></body></html>`,
      ),
    );
    expect(verdict).toMatchObject({
      outcome: "needs_browser",
      reason: "app_shell",
      evidence: { matched: [] },
    });
  });

  test("a rendered list page with our VIN passes; one with only other VINs is the wrong vehicle", () => {
    const list = (vins: string[]) =>
      rtpPage(
        `<html><body><h2>1997 Ferrari F355</h2><table>${vins.map((vin) => `<tr><td>1997</td><td>Ferrari</td><td>F355</td><td>${vin}</td></tr>`).join("")}</table></body></html>`,
      );
    expect(
      ProviderLinkCheck.classifyBrowser(rtpSample, list([rtpSample.vin])),
    ).toMatchObject({ outcome: "pass", evidence: { matched: ["vin"] } });
    expect(
      ProviderLinkCheck.classifyBrowser(rtpSample, list([OTHER_VIN])),
    ).toMatchObject({ outcome: "fail", reason: "wrong_vehicle" });
  });

  test("a rendered page still showing only what its URL says is unconfirmed, not a pass or a fail", () => {
    expect(
      ProviderLinkCheck.classifyBrowser(
        rtpSample,
        rtpPage(
          `<html><body><h2>1997 Ferrari F355</h2><p>No vehicles found.</p></body></html>`,
        ),
      ),
    ).toMatchObject({ outcome: "inconclusive", reason: "unconfirmed" });
  });

  test("a 200 page for a missing stock number that repeats the URL in its title is not a pass (URG)", () => {
    const urg: LinkSample = {
      ...inventorySample,
      source: "urgiis",
      stockNumber: "S999991",
      year: 2008,
      make: "Dodge",
      model: "Caravan",
      destination: {
        kind: "inventory",
        href: "https://chuckransautoparts.com/parts/DODGE/CARAVAN/S999991/2008",
      },
    };
    const verdict = ProviderLinkCheck.classifyHttp(
      urg,
      page({
        requestedUrl: urg.destination.href,
        finalUrl: urg.destination.href,
        body: `<html><head><title>Used 2008 DODGE CARAVAN S999991 - Chuckran Auto Parts</title></head><body><h1>Used 2008 DODGE CARAVAN S999991</h1><p>No parts found.</p><p>${filler}</p></body></html>`,
      }),
    );
    expect(verdict.outcome).not.toBe("pass");
    expect(verdict.evidence.matched).toEqual([]);
  });

  test("a stock number only in the link's fragment is still evidence: the server never sees it (URG model page)", () => {
    const href =
      "https://caltonautoparts.com/parts/AMERICAN_MOTORS/CONCORD/#J04254";
    const calton: LinkSample = {
      ...inventorySample,
      source: "calton",
      vin: "A1234567",
      stockNumber: "J04254",
      year: 1979,
      make: "American Motors",
      model: "Concord",
      destination: { kind: "inventory", href },
    };
    const card = (stock: string, vin: string) =>
      `<div class="card" id="${stock}"><p>1979 AMERICAN MOTORS CONCORD</p><p>Stock: ${stock}</p><p>VIN: ${vin}</p></div>`;
    expect(
      ProviderLinkCheck.classifyHttp(
        calton,
        page({
          requestedUrl: href,
          finalUrl:
            "https://caltonautoparts.com/parts/AMERICAN_MOTORS/CONCORD/",
          body: `<html><head><title>Used AMERICAN MOTORS CONCORD Parts</title></head><body>${card("J04254", "A1234567")}${card("L09006", OTHER_VIN)}<p>${filler}</p></body></html>`,
        }),
      ),
    ).toMatchObject({
      outcome: "pass",
      evidence: { matched: ["stock", "year-make-model"] },
    });
  });

  test("a not-found page that shows the requested URL's VIN is a soft 404 (Row52)", () => {
    const row52: LinkSample = {
      ...inventorySample,
      source: "row52",
      destination: {
        kind: "inventory",
        href: `https://row52.com/Vehicle/Index/${VIN}`,
      },
    };
    expect(
      ProviderLinkCheck.classifyHttp(
        row52,
        page({
          requestedUrl: row52.destination.href,
          finalUrl: row52.destination.href,
          body: `<html><head><title>Page Not Found - Row52</title></head><body><h1>Page not found</h1><p>Requested URL: /Vehicle/Index/${VIN}</p><p>${filler}</p></body></html>`,
        }),
      ),
    ).toMatchObject({ outcome: "fail", reason: "soft_404" });
  });

  test("a page listing other vehicles needs our VIN or stock number, not just the year, make and model", () => {
    expect(
      ProviderLinkCheck.classifyHttp(
        inventorySample,
        page({
          body: `<html><body><table><tr><td>2003 Honda Accord</td><td>${OTHER_VIN}</td></tr></table><p>${filler}</p></body></html>`,
        }),
      ),
    ).toMatchObject({ outcome: "fail", reason: "wrong_vehicle" });
  });
});

describe("model matching", () => {
  test("a model whose first word is one character matches as a whole (3 Series)", () => {
    expect(
      ProviderLinkCheck.classifyHttp(
        { ...inventorySample, make: "BMW", model: "3 Series", year: 2010 },
        page({
          body: `<html><body><h1>2010 BMW 3 Series</h1><p>${filler}</p></body></html>`,
        }),
      ),
    ).toMatchObject({
      outcome: "pass",
      evidence: { matched: ["year-make-model"] },
    });
  });

  test("a rendered page with our year and make under another model name is unconfirmed, not missing (Rightway B-Series shown as B2500)", () => {
    const rightway: LinkSample = {
      ...inventorySample,
      source: "rightway",
      vin: "4F4YR16C7XTM24971",
      stockNumber: null,
      year: 1999,
      make: "Mazda",
      model: "B-Series",
      destination: {
        kind: "inventory",
        href: "https://rightwayautorecycling.com/vehicle-search/?inventory_id=1773",
      },
    };
    expect(
      ProviderLinkCheck.classifyBrowser(
        rightway,
        page({
          requestedUrl: rightway.destination.href,
          finalUrl: rightway.destination.href,
          body: `<html><head><title>Vehicle Search - Rightway Auto Recycling</title></head><body><div class="vehicle"><h3>Mazda B2500 1999</h3><p>Row 12</p></div></body></html>`,
        }),
      ),
    ).toMatchObject({ outcome: "inconclusive", reason: "unconfirmed" });
  });
});

describe("browser re-checks", () => {
  test("a rendered page with the vehicle passes", () => {
    const verdict = ProviderLinkCheck.classifyBrowser(
      inventorySample,
      page({
        body: `<html><head><title>Ario</title></head><body><div id="root"><h2>2003 Honda Accord</h2><span>${VIN}</span></div></body></html>`,
      }),
    );
    expect(verdict.outcome).toBe("pass");
  });

  test("a rendered page still without the vehicle fails", () => {
    const verdict = ProviderLinkCheck.classifyBrowser(
      inventorySample,
      page({
        body: `<html><head><title>Ario</title></head><body><div id="root"><p>No vehicles match your search.</p></div></body></html>`,
      }),
    );
    expect(verdict).toMatchObject({
      outcome: "fail",
      reason: "vehicle_missing",
    });
  });

  test("a challenge the browser cannot pass is inconclusive", () => {
    const verdict = ProviderLinkCheck.classifyBrowser(
      inventorySample,
      page({
        status: 403,
        challengeHeader: true,
        body: `<html><head><title>Just a moment...</title></head><body><script src="/cdn-cgi/challenge-platform/scripts/jsd/main.js"></script></body></html>`,
      }),
    );
    expect(verdict).toMatchObject({
      outcome: "inconclusive",
      reason: "challenge",
    });
  });

  test("a browser timeout is inconclusive", () => {
    expect(
      ProviderLinkCheck.classifyBrowser(inventorySample, {
        kind: "error",
        requestedUrl: inventorySample.destination.href,
        reason: "timeout",
        message: "page.goto: Timeout 25000ms exceeded.",
      }),
    ).toMatchObject({ outcome: "inconclusive", reason: "timeout" });
  });
});

describe("evidence", () => {
  test("the excerpt is the page title and the start of its visible text, without scripts", () => {
    const verdict = ProviderLinkCheck.classifyHttp(
      inventorySample,
      page({
        body: `<html><head><title>2003 Honda &amp; Accord</title><script>var secret = "x";</script></head><body><p>VIN ${VIN}</p></body></html>`,
      }),
    );
    expect(verdict.evidence.excerpt).toBe(`2003 Honda & Accord | VIN ${VIN}`);
  });

  test("past a long banner, the excerpt shows the text around the first matched identifier", () => {
    const banner =
      "Consent Details. This website uses cookies to improve your experience. ".repeat(
        8,
      );
    const verdict = ProviderLinkCheck.classifyHttp(
      inventorySample,
      page({
        body: `<html><head><title>Vehicle</title></head><body><div>${banner}</div><p>VIN ${VIN}</p></body></html>`,
      }),
    );
    expect(verdict.evidence.excerpt).toContain(VIN);
    expect(verdict.evidence.excerpt.startsWith("Vehicle | ")).toBe(true);
  });
});
