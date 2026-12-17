import { expect, test } from "bun:test";
import { SiteStatus } from "./site-status.ts";

const section = (id: string, position: number) => ({
  type: "status_page_section",
  id,
  attributes: { position },
});

const resource = (sectionId: number, status: string) => ({
  type: "status_page_resource",
  attributes: { status_page_section_id: sectionId, status },
});

test("the site's status reads only the first section, not late provider crawls", () => {
  const page = (site: string) => ({
    included: [
      section("2", 1),
      section("1", 0),
      resource(1, site),
      resource(2, "downtime"),
      resource(2, "degraded"),
      { type: "status_update", attributes: {} },
    ],
  });

  expect(SiteStatus.parse(page("operational"))).toBe("operational");
  expect(SiteStatus.parse(page("degraded"))).toBe("degraded");
  expect(SiteStatus.parse(page("downtime"))).toBe("downtime");
});

test("an empty or reshaped page reads as unknown", () => {
  expect(SiteStatus.parse({ included: [] })).toBe("unknown");
  expect(SiteStatus.parse({ included: [section("1", 0)] })).toBe("unknown");
  expect(SiteStatus.parse({ included: [resource(1, "operational")] })).toBe("unknown");
  expect(SiteStatus.label("unknown")).toBe("System status");
  expect(SiteStatus.label("operational")).toBe("All systems operational");
});
