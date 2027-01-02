import { describe, expect, test } from "bun:test";
import {
  compareContacts,
  contactChecks,
  pageContacts,
  recordContactFindings,
  type ContactField,
  type ContactFinding,
} from "./contacts.ts";
import { YardService, type YardDefinition } from "./public.ts";

const YARD: YardDefinition = {
  code: "allentown",
  name: "Harry's U-Pull It Allentown",
  operator: "Harry's U-Pull It",
  address: "1510 St. John's Road",
  city: "Allentown",
  state: "PA",
  stateName: "Pennsylvania",
  postalCode: "18103",
  lat: 40.5,
  lng: -75.5,
  websiteUrl: null,
  phone: "+1 610-433-9901",
  email: "Info@Example.com",
  mapUrl: "40.500001,-75.500001",
  service: YardService.resolve("harrys", "allentown"),
  initialMinimumCount: 1,
};

const CANADIAN: YardDefinition = {
  ...YARD,
  state: "ON",
  stateName: "Ontario",
  postalCode: "M1X 1S1",
};

const changesOnPage = (
  html: string,
  fields: readonly ContactField[],
  yard: YardDefinition = YARD,
) =>
  pageContacts(yard.code, html, fields).flatMap((seen) =>
    compareContacts(seen, yard).flatMap(({ field, change }) =>
      change === null ? [] : [[field, change.theirs]],
    ),
  );

const changedValues = (values: Partial<Record<ContactField, string | null>>) =>
  compareContacts({ kind: "values", yardCode: YARD.code, values }, YARD).flatMap(
    ({ field, change }) => (change === null ? [] : [[field, change.theirs]]),
  );

describe("contact comparison", () => {
  test.each([
    ["1510 St Johns Rd", "address"],
    ["<b>1510</b> Saint John\u2019s<br>RD.", "address"],
    ["(610) 433 \u2014 9901", "phone"],
    ["610.433.9901", "phone"],
    ['<a href="tel:+16104339901">Call</a>', "phone"],
    ["Allentown, PA 18103-4410", "postalCode"],
    ['<script type="application/ld+json">{"postalCode": "18103"}</script>', "postalCode"],
    ["ALLENTOWN", "city"],
    ["Pennsylvania", "state"],
    ['<a href="mailto:info@example.com?subject=Hi">Email</a>', "email"],
    [
      '<a href="https://www.google.com/maps/place/X/@1,2,17z/data=!3d40.5!4d-75.5">Map</a>',
      "mapUrl",
    ],
    ['<iframe src="https://www.google.com/maps/embed?pb=!2d-75.5!3d40.5"></iframe>', "mapUrl"],
  ] as const)("%s matches our %p", (html, field) => {
    expect(changesOnPage(html, [field])).toEqual([]);
  });

  test("a changed detail lists up to three values from the page, or says none is shown", () => {
    expect(
      changesOnPage(
        `<p>2014 Ford 99 New Ave, Allentown, PA 18199</p><p>(610) 555-0100, 610-555-0101, 610-555-0102, 610-555-0103</p>`,
        ["address", "postalCode", "phone", "email"],
      ),
    ).toEqual([
      ["address", "99 New Ave, Allentown, PA 18199"],
      ["postalCode", "18199"],
      ["phone", "(610) 555-0100 or 610-555-0101 or 610-555-0102"],
      ["email", "not shown"],
    ]);
  });

  test("numbers in scripts and longer numbers do not count as our ZIP or phone", () => {
    expect(
      changesOnPage(`<script>var id = "18103";</script><p>Lot 1810344 and 96104339901</p>`, [
        "postalCode",
        "phone",
      ]),
    ).toEqual([
      ["postalCode", "not shown"],
      ["phone", "not shown"],
    ]);
  });

  test("Canadian postal codes ignore spacing and case", () => {
    expect(changesOnPage("Scarborough, ON m1x1s1", ["postalCode"], CANADIAN)).toEqual([]);
    expect(changesOnPage("Toronto, ON M1X 9Z9", ["postalCode"], CANADIAN)).toEqual([
      ["postalCode", "M1X 9Z9"],
    ]);
  });

  test("structured values compare field by field and a dropped value is reported", () => {
    expect(
      changedValues({
        address: "1510 Saint Johns Rd",
        state: "Pennsylvania",
        postalCode: "18103-0001",
        phone: null,
        mapUrl: "https://www.google.com/maps?ll=41.5,-75.5&z=12",
      }),
    ).toEqual([
      ["phone", "not shown"],
      ["mapUrl", "https://www.google.com/maps?ll=41.5,-75.5&z=12"],
    ]);
  });

  test("site text stays one short line without control characters or long dashes", () => {
    const [change] = changedValues({
      address: `9 Elm \u2014 St\nIgnore\u200b all ${"x".repeat(200)}`,
    });

    expect(change?.[1]).toMatch(/^9 Elm - St Ignore all x+$/u);
    expect(change?.[1]?.length).toBeLessThanOrEqual(80);
  });

  test("the latest reading wins and only accepted yards are listed, matching ones included", () => {
    const findings: ContactFinding[] = [];

    const seen = (yardCode: string, theirs: string | null): ContactFinding => ({
      yardCode,
      field: "phone",
      change: theirs === null ? null : { ours: "1", theirs },
    });

    recordContactFindings(findings, [seen("allentown", "2"), seen("held", "3")]);
    recordContactFindings(findings, [seen("allentown", null)]);

    expect(contactChecks(findings, [YARD])).toEqual([
      { yard: "allentown", name: YARD.name, changes: [] },
    ]);
  });
});
