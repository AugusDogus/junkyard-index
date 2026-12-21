import { describe, expect, test } from "bun:test";
import { PartsAffiliate } from "./parts-affiliate.ts";

describe("PartsAffiliate", () => {
  test("stays disabled when no valid EPN campaign ID is configured", () => {
    const disabled = PartsAffiliate.resolveConfig({
      envCampaignId: undefined,
      allowPreviewOverride: false,
      searchParams: new URLSearchParams(),
    });

    expect(disabled).toEqual({ ebayCampaignId: null });

    const invalid = PartsAffiliate.resolveConfig({
      envCampaignId: "not-a-campaign-id",
      allowPreviewOverride: false,
      searchParams: new URLSearchParams(),
    });

    expect(invalid).toEqual({ ebayCampaignId: null });
  });

  test("honors preview query override only outside production", () => {
    const params = new URLSearchParams("jyi_affiliate=preview");

    const preview = PartsAffiliate.resolveConfig({
      allowPreviewOverride: true,
      searchParams: params,
    });

    expect(preview.ebayCampaignId).toBe("5330000000");

    const prod = PartsAffiliate.resolveConfig({
      allowPreviewOverride: false,
      searchParams: params,
    });

    expect(prod.ebayCampaignId).toBeNull();
  });

  test("builds valid eBay Motors Parts URLs and omits raw VINs", () => {
    const vehicleLink = PartsAffiliate.buildEbayMotorsLink({
      campaignId: "5339012345",
      surface: "search_zero",
      vehicleQuery: "2012 Honda Civic",
    });

    expect(vehicleLink).not.toBeNull();
    expect(vehicleLink?.vehicleLabel).toBe("2012 Honda Civic");
    expect(vehicleLink?.hasVehicleContext).toBe(true);

    const parsed = new URL(vehicleLink?.href ?? "");
    expect(parsed.origin).toBe("https://www.ebay.com");
    expect(parsed.pathname).toBe("/sch/6028/i.html");
    expect(parsed.searchParams.get("_nkw")).toBe("2012 Honda Civic parts");
    expect(parsed.searchParams.get("campid")).toBe("5339012345");
    expect(parsed.searchParams.get("customid")).toBe("jyi_search_zero");

    const vinLink = PartsAffiliate.buildEbayMotorsLink({
      campaignId: "5339012345",
      surface: "search_zero",
      vehicleQuery: "1GKS2EEF8BR388272",
    });

    expect(vinLink?.vehicleLabel).toBeNull();
    expect(vinLink?.hasVehicleContext).toBe(false);
    expect(new URL(vinLink?.href ?? "").searchParams.get("_nkw")).toBe("OEM auto parts");
  });

  test("renders escaped model fallback markup with sponsored rel and no em dashes", () => {
    const html = PartsAffiliate.renderModelAffiliateHtml({
      campaignId: "5339012345",
      surface: "model_page",
      subject: "Ford F-150",
    });

    expect(html).not.toBeNull();
    expect(html).toContain("Need Ford F-150 parts shipped today?");
    expect(html).toContain("Search eBay Motors for Ford F-150 parts");
    expect(html).toContain('rel="noopener noreferrer sponsored"');
    expect(html).toContain('data-affiliate-partner="ebay_motors"');
    expect(html).toContain('data-affiliate-surface="model_page"');
    expect(html).not.toContain("\u2014");
  });

  test("round-trips encoded headers cleanly", () => {
    const encoded = PartsAffiliate.encodeHeader({ ebayCampaignId: "5339012345" });
    expect(PartsAffiliate.decodeHeader(encoded)).toEqual({ ebayCampaignId: "5339012345" });
    expect(PartsAffiliate.decodeHeader("corrupted")).toEqual({ ebayCampaignId: null });
  });
});
