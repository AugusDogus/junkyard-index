import { describe, expect, test } from "bun:test";
import { Experiments, type ExperimentDefinition } from "./experiments.ts";

describe("Experiments", () => {
  test("assigns variants deterministically for a seed and splits roughly evenly", () => {
    let control = 0;
    let treatment = 0;

    for (let index = 0; index < 1000; index += 1) {
      const seed = index.toString(16).padStart(32, "0");

      const first = Experiments.resolveRequest({
        cookie: `jyi_exp=${seed}`,
        crawler: false,
        secure: true,
        allowOverride: false,
        searchParams: new URLSearchParams(),
        geo: {},
      });

      const second = Experiments.resolveRequest({
        cookie: `jyi_exp=${seed}`,
        crawler: false,
        secure: true,
        allowOverride: false,
        searchParams: new URLSearchParams(),
        geo: {},
      });

      expect(first.assignments).toEqual(second.assignments);
      expect(first.setCookie).toBeNull();

      if (first.assignments.inline_alert_cta_v1 === "control") control += 1;
      else treatment += 1;
    }

    expect(control).toBeGreaterThan(420);
    expect(treatment).toBeGreaterThan(420);
  });

  test("issues a first-party seed cookie for eligible visitors without one", () => {
    const result = Experiments.resolveRequest({
      crawler: false,
      secure: true,
      allowOverride: false,
      searchParams: new URLSearchParams(),
      geo: {},
      generateSeed: () => "0123456789abcdef0123456789abcdef",
    });

    expect(result.setCookie).toBe(
      "jyi_exp=0123456789abcdef0123456789abcdef; Path=/; Max-Age=2592000; SameSite=Lax; Secure",
    );
  });

  test("honors DNT, Sec-GPC, PostHog opt-out cookie, and crawlers without setting cookies", () => {
    for (const scenario of [
      { dnt: "1", crawler: false },
      { secGpc: "1", crawler: false },
      { cookie: "__ph_opt_in_out_phc_test=0", crawler: false },
      { crawler: true },
    ]) {
      const result = Experiments.resolveRequest({
        ...scenario,
        secure: true,
        allowOverride: false,
        searchParams: new URLSearchParams(),
        geo: {},
        generateSeed: () => "ffffffffffffffffffffffffffffffff",
      });

      expect(result.assignments).toEqual(Experiments.defaults);
      expect(result.setCookie).toBeNull();
    }
  });

  test("supports geo targeting and geo holdout regions", () => {
    const geoExperiment: ExperimentDefinition = {
      id: "inline_alert_cta_v1",
      variants: ["control", "contextual_trial"],
      weights: [0, 10000],
      geo: {
        countries: ["US"],
        geoHoldoutRegions: ["OH"],
      },
    };

    const seed = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
    expect(Experiments.assignVariant(seed, geoExperiment, { country: "US", region: "TX" })).toBe(
      "contextual_trial",
    );
    expect(Experiments.assignVariant(seed, geoExperiment, { country: "US", region: "OH" })).toBe(
      "control",
    );
    expect(Experiments.assignVariant(seed, geoExperiment, { country: "CA", region: "ON" })).toBe(
      "control",
    );
  });

  test("honors preview query override only when allowOverride is true", () => {
    const params = new URLSearchParams("jyi_exp=inline_alert_cta_v1:contextual_trial");

    const preview = Experiments.resolveRequest({
      crawler: true,
      secure: true,
      allowOverride: true,
      searchParams: params,
      geo: {},
    });

    expect(preview.assignments.inline_alert_cta_v1).toBe("contextual_trial");

    const prod = Experiments.resolveRequest({
      crawler: true,
      secure: true,
      allowOverride: false,
      searchParams: params,
      geo: {},
    });

    expect(prod.assignments.inline_alert_cta_v1).toBe("control");
  });

  test("round-trips encoded headers and falls back cleanly on malformed values", () => {
    const encoded = Experiments.encodeHeader({
      inline_alert_cta_v1: "contextual_trial",
      trial_proof_geo_v1: "geo_proof_trial",
      yard_puller_cta_v1: "contact_row",
    });

    expect(Experiments.decodeHeader(encoded)).toEqual({
      inline_alert_cta_v1: "contextual_trial",
      trial_proof_geo_v1: "geo_proof_trial",
      yard_puller_cta_v1: "contact_row",
    });

    const legacyEncoded = encodeURIComponent(
      JSON.stringify({
        inline_alert_cta_v1: "contextual_trial",
        trial_proof_geo_v1: "geo_proof_trial",
      }),
    );

    expect(Experiments.decodeHeader(legacyEncoded)).toEqual({
      inline_alert_cta_v1: "contextual_trial",
      trial_proof_geo_v1: "geo_proof_trial",
      yard_puller_cta_v1: "control",
    });

    expect(Experiments.decodeHeader("not-valid-json")).toEqual(Experiments.defaults);
    expect(Experiments.decodeHeader(undefined)).toEqual(Experiments.defaults);
  });

  test("renders localized geo proof banner for high-density states and falls back to national counts", () => {
    const catalog = {
      totalYards: 620,
      totalVehicles: 512000,
      totalWeekly: 18400,
      regions: [
        { code: "TX", name: "Texas", yards: 68, vehicles: 54000, weekly: 1842 },
        { code: "WY", name: "Wyoming", yards: 1, vehicles: 120, weekly: 5 },
      ],
    };

    const texasHtml = Experiments.renderPricingGeoProofHtml(catalog, {
      country: "US",
      region: "TX",
    });

    expect(texasHtml).toContain(
      "Tracking 68 yards and 1,842 new donor arrivals this week in Texas.",
    );
    expect(texasHtml).toContain('data-exp-geo="TX"');
    expect(texasHtml).toContain("7-day free trial ($0 today, cancel anytime)");
    expect(texasHtml).not.toContain("\u2014");

    const lowDensityHtml = Experiments.renderPricingGeoProofHtml(catalog, {
      country: "US",
      region: "WY",
    });

    expect(lowDensityHtml).toContain(
      "Tracking 620 yards and 18,400 new donor arrivals this week across North America.",
    );
    expect(lowDensityHtml).toContain('data-exp-geo="national"');
  });

  test("renders escaped contextual alert aside markup without em dashes", () => {
    const modelHtml = Experiments.renderContextualAlertAsideHtml({
      surface: "model_page",
      subject: 'Honda <Civic> "Si"',
      searchHref: "/search?q=Honda%20Civic",
      hasSession: false,
    });

    expect(modelHtml).toContain(
      "Notify me when a Honda &lt;Civic&gt; &quot;Si&quot; arrives nearby",
    );
    expect(modelHtml).toContain("Start 7-day free trial");
    expect(modelHtml).toContain("sm:justify-end");
    expect(modelHtml.indexOf("Search every")).toBeLessThan(
      modelHtml.indexOf("Start 7-day free trial"),
    );
    expect(modelHtml).toContain(
      "/auth/sign-up?returnTo=%2Fsubscribe%3Ftier%3Dfull%26interval%3Dannual",
    );
    expect(modelHtml).not.toContain("\u2014");

    const yardHtml = Experiments.renderContextualAlertAsideHtml({
      surface: "yard_page",
      subject: "Audi A4",
      place: "LKQ Austin",
      city: "Austin",
      searchHref: "/search?q=Audi%20A4",
      hasSession: true,
    });

    expect(yardHtml).toContain("Notify me when an Audi A4 arrives at LKQ Austin");
    expect(yardHtml).toContain('href="/subscribe?tier=full&amp;interval=annual"');
    expect(yardHtml).toContain("sm:justify-end");
    expect(yardHtml.indexOf("Search every Audi A4")).toBeLessThan(
      yardHtml.indexOf("Start 7-day free trial"),
    );
    expect(yardHtml).not.toContain("\u2014");
  });

  test("renders escaped above-the-fold yard header alert link without em dashes", () => {
    const genericHtml = Experiments.renderYardHeaderAlertHtml({
      subject: "",
      hasSession: false,
    });

    expect(genericHtml).toContain("Get arrival alerts for this yard (7-day free trial)");
    expect(genericHtml).toContain('data-exp-surface="yard_header"');
    expect(genericHtml).toContain(
      "/auth/sign-up?returnTo=%2Fsubscribe%3Ftier%3Dfull%26interval%3Dannual",
    );
    expect(genericHtml).not.toContain("\u2014");

    const makeHtml = Experiments.renderYardHeaderAlertHtml({
      subject: 'Honda <"Si">',
      hasSession: true,
    });

    expect(makeHtml).toContain(
      "Get Honda &lt;&quot;Si&quot;&gt; arrival alerts for this yard (7-day free trial)",
    );
    expect(makeHtml).toContain('href="/subscribe?tier=full&amp;interval=annual"');
    expect(makeHtml).not.toContain("\u2014");
  });

  test("buckets yard_puller_cta_v1 independently, honors preview override, and defaults crawlers to control", () => {
    let control = 0;
    let contactRow = 0;

    for (let index = 0; index < 1000; index += 1) {
      const seed = index.toString(16).padStart(32, "0");

      const result = Experiments.resolveRequest({
        cookie: `jyi_exp=${seed}`,
        crawler: false,
        secure: true,
        allowOverride: false,
        searchParams: new URLSearchParams(),
        geo: {},
      });

      if (result.assignments.yard_puller_cta_v1 === "control") control += 1;
      else contactRow += 1;
    }

    expect(control).toBeGreaterThan(420);
    expect(contactRow).toBeGreaterThan(420);

    const params = new URLSearchParams("jyi_exp=yard_puller_cta_v1:contact_row");

    const preview = Experiments.resolveRequest({
      crawler: true,
      secure: true,
      allowOverride: true,
      searchParams: params,
      geo: {},
    });

    expect(preview.assignments.yard_puller_cta_v1).toBe("contact_row");
    expect(preview.setCookie).toBeNull();

    const prodCrawler = Experiments.resolveRequest({
      crawler: true,
      secure: true,
      allowOverride: false,
      searchParams: params,
      geo: {},
    });

    expect(prodCrawler.assignments.yard_puller_cta_v1).toBe("control");
    expect(prodCrawler.setCookie).toBeNull();

    expect(Experiments.primaryExperiment(preview.assignments, "yard_puller_cta_v1")).toEqual({
      experiment_id: "yard_puller_cta_v1",
      variant: "contact_row",
    });
  });

  test("renders escaped yard puller contact row with chain border guard and dedicated telemetry", () => {
    const independentHtml = Experiments.renderYardPullerContactRowHtml({
      yardName: 'Joe\'s <Auto> "U-Pull"',
      city: "San Antonio",
      state: "TX",
      hasChain: false,
    });

    expect(independentHtml).toContain("border-t");
    expect(independentHtml).toContain('data-puller-cta="yard_puller_cta_v1"');
    expect(independentHtml).toContain('data-puller-click="yard_puller_cta_v1"');
    expect(independentHtml).toContain('data-puller-has-chain="false"');
    expect(independentHtml).toContain('rel="nofollow"');
    expect(independentHtml).toContain("Here often?");
    expect(independentHtml).toContain("Get paid to pull parts");
    expect(independentHtml).toContain(
      'href="/bounties?action=become-puller&amp;yard=Joe%27s+%3CAuto%3E+%22U-Pull%22&amp;city=San+Antonio&amp;state=TX"',
    );
    expect(independentHtml).not.toContain("data-exp-cta");
    expect(independentHtml).not.toContain("data-cro-action");
    expect(independentHtml).not.toContain("\u2014");

    const chainHtml = Experiments.renderYardPullerContactRowHtml({
      yardName: "LKQ Pick Your Part Austin",
      city: "Austin",
      state: "TX",
      hasChain: true,
    });

    expect(chainHtml).toContain("mt-2.5");
    expect(chainHtml).not.toContain("border-t");
    expect(chainHtml).toContain('data-puller-has-chain="true"');
    expect(chainHtml).not.toContain("\u2014");
  });

  test("decodes raw HTMLRewriter attribute entities in a single pass without double-escaping", () => {
    const rawYardName = "Grandpa John&#x27;s Pick &amp; Pull";
    const decodedYardName = Experiments.decodeHtmlAttribute(rawYardName);

    expect(decodedYardName).toBe("Grandpa John's Pick & Pull");
    expect(Experiments.decodeHtmlAttribute("&lt;&quot;A&#39;B&apos;&gt;")).toBe(`<"A'B'>`);
    expect(Experiments.decodeHtmlAttribute("&amp;#x27;")).toBe("&#x27;");
    expect(Experiments.decodeHtmlAttribute("&#x110000;&#xD800;&#0;")).toBe(
      "&#x110000;&#xD800;&#0;",
    );

    const pullerHtml = Experiments.renderYardPullerContactRowHtml({
      yardName: decodedYardName,
      city: "Green Bay",
      state: "WI",
      hasChain: false,
    });

    expect(pullerHtml).toContain(
      'href="/bounties?action=become-puller&amp;yard=Grandpa+John%27s+Pick+%26+Pull&amp;city=Green+Bay&amp;state=WI"',
    );
    expect(pullerHtml).not.toContain("%26%23x27%3B");
    expect(pullerHtml).not.toContain("%26amp%3B");

    const asideHtml = Experiments.renderContextualAlertAsideHtml({
      surface: "yard_page",
      subject: "",
      place: decodedYardName,
      city: "Green Bay",
      searchHref: Experiments.decodeHtmlAttribute("/search?make=Ford&amp;model=F-150"),
      hasSession: false,
    });

    expect(asideHtml).toContain("arrives at Grandpa John's Pick &amp; Pull");
    expect(asideHtml).not.toContain("&amp;#x27;");
    expect(asideHtml).not.toContain("&amp;amp;");
    expect(asideHtml).toContain('href="/search?make=Ford&amp;model=F-150"');
  });
});
