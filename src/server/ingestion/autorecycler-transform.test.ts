import { describe, expect, test } from "bun:test";
import {
  parseAutorecyclerNameText,
  transformAutorecyclerMsearchHit,
} from "./autorecycler-transform";

describe("autorecycler transform", () => {
  test.each([
    ["2000 Datsun - Nissan Sentra", "Nissan", "Sentra"],
    ["2000 IC Corporation CE", "IC Corporation", "CE"],
    ["2000 Volvo White GMC WIA", "Volvo White GMC", "WIA"],
  ])("parses complete evidenced make labels: %s", (raw, make, model) => {
    expect(parseAutorecyclerNameText(raw, undefined)).toEqual({
      year: 2000,
      make,
      model,
    });
  });
  test("parseAutorecyclerNameText parses leading year in name_text", () => {
    expect(parseAutorecyclerNameText("2000 Nissan Sentra", undefined)).toEqual({
      year: 2000,
      make: "Nissan",
      model: "Sentra",
    });
  });

  test("parseAutorecyclerNameText falls back to vehicle_year_number", () => {
    expect(parseAutorecyclerNameText("Nissan Sentra", 2001)).toEqual({
      year: 2001,
      make: "Nissan",
      model: "Sentra",
    });
  });

  test("parseAutorecyclerNameText leaves the model empty when only a make is present", () => {
    expect(parseAutorecyclerNameText("BMW", 2001)).toEqual({
      year: 2001,
      make: "BMW",
      model: "",
    });
  });

  test("parseAutorecyclerNameText keeps multi-word makes together", () => {
    expect(
      parseAutorecyclerNameText("2012 Land Rover Range Rover Sport", undefined),
    ).toEqual({
      year: 2012,
      make: "Land Rover",
      model: "Range Rover Sport",
    });
  });

  test("parseAutorecyclerNameText keeps hyphenated multi-word makes together", () => {
    expect(
      parseAutorecyclerNameText("1999 Mercedes-Benz C230", undefined),
    ).toEqual({
      year: 1999,
      make: "Mercedes-Benz",
      model: "C230",
    });
  });

  test("parseAutorecyclerNameText canonicalizes spaced multi-word makes", () => {
    expect(
      parseAutorecyclerNameText("1979 Rolls Royce Silver Shadow", undefined),
    ).toEqual({
      year: 1979,
      make: "Rolls-Royce",
      model: "Silver Shadow",
    });
  });

  test("parseAutorecyclerNameText buckets numeric junk makes into Other", () => {
    expect(parseAutorecyclerNameText("2015 1963 Corvette", undefined)).toEqual({
      year: 2015,
      make: "Other",
      model: "Corvette",
    });
  });

  test.each(["2000 Chevrolet", "BMW", "2012 Land Rover"])(
    "rejects a missing model without inventing one (%s)",
    (name) => {
      const geo = {
        orgLookup: "ORG1",
        lat: 1,
        lng: 1,
        locationName: "Yard",
        locationCity: "City",
        state: "California",
        stateAbbr: "CA",
      };
      expect(
        transformAutorecyclerMsearchHit(
          {
            vin_text: "3N1CB51D7YL308709",
            inventory_id_text: "1774437931255x929776907807752400",
            name_text: name,
            vehicle_year_number: 2000,
            organization_custom_organization: "ORG1",
          },
          geo,
        ),
      ).toBeNull();
    },
  );

  test("transformAutorecyclerMsearchHit builds canonical vehicle", () => {
    const geo = {
      orgLookup: "ORG1",
      lat: 36.1,
      lng: -80.2,
      locationName: "Foss Winston-Salem",
      locationCity: "Winston-Salem",
      state: "North Carolina",
      stateAbbr: "NC",
    };
    const src = {
      vin_text: "3N1CB51D7YL308709",
      inventory_id_text: "1774437931255x929776907807752400",
      name_text: "2000 Nissan Sentra",
      vehicle_year_number: 2000,
      exterior_color_text: "GREY",
      stock_number_text: "STK1",
      organization_custom_organization: "ORG1",
      row_text: "300",
      added_date_date: 1_774_396_800_000,
      preview_image_image: "//cdn.example/img.jpg",
      engine_size_text: "1.589545208L",
    };
    const v = transformAutorecyclerMsearchHit(src, geo);
    expect(v).not.toBeNull();
    expect(v?.engine).toBe("1.6L");
    expect(v!.vin).toBe("3N1CB51D7YL308709");
    expect(v!.source).toBe("autorecycler");
    expect(v!.imageUrl).toBe("https://cdn.example/img.jpg");
    // AutoRecycler's /details/<id> pages now 404, and no other page opens
    // this yard's vehicles.
    expect(v!.detailsUrl).toBeNull();
    expect(v!.lat).toBe(36.1);
    expect(v!.lng).toBe(-80.2);
    expect(v!.locationName).toBe("Foss Winston-Salem");
    expect(v!.locationCity).toBe("Winston-Salem");
    expect(v!.stateAbbr).toBe("NC");
    expect(v!.color).toBe("Gray");
  });

  test.each([
    [
      "1348695171700984260__LOOKUP__1672882562847x152496749538181120",
      "2007 Ford F-250 Super Duty",
      "https://a1-metals.com/inventory-v2/a1-metals?make=Ford&model=F-250%20Super%20Duty",
    ],
    [
      "1348695171700984260__LOOKUP__1727808874603x499378618447920300",
      "1998 Pontiac Firebird",
      "https://ario.autorecycler.io/yard/jdm-automotive-recycling",
    ],
  ])("links yard %s to its search page", (org, name, href) => {
    const v = transformAutorecyclerMsearchHit(
      {
        vin_text: "2G2FS22K1W2230348",
        inventory_id_text: "1727809277891x762467637828916300",
        name_text: name,
        organization_custom_organization: org,
      },
      {
        orgLookup: org,
        lat: 1,
        lng: 1,
        locationName: "Yard",
        locationCity: "City",
        state: "North Carolina",
        stateAbbr: "NC",
      },
    );
    expect(v?.detailsUrl).toBe(href);
  });
});
