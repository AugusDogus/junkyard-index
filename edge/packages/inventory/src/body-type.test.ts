import { expect, test } from "bun:test";
import { BodyType } from "./body-type.ts";

const car = (year: number, make: string, model: string, bodyClass: string | null, vin = "") =>
  BodyType.resolve({ vin, year, make, model, bodyClass });

const pickup = (vin: string, year: number, make: string, model: string) =>
  car(year, make, model, "Pickup", vin);

test("NHTSA's stored classes map to a drawing", () => {
  expect(car(2013, "Chrysler", "200", "Sedan/Saloon")).toBe("sedan");
  expect(car(2008, "Dodge", "Caliber", "Hatchback/Liftback/Notchback")).toBe("hatchback");
  expect(
    car(2015, "Ford", "Explorer", "Sport Utility Vehicle [SUV]/Multipurpose Vehicle [MPV]"),
  ).toBe("suv");
  expect(car(2012, "Audi", "Q5", "Crossover Utility Vehicle [CUV]")).toBe("suv");
  expect(car(2001, "Mitsubishi", "Eclipse", "Convertible/Cabriolet")).toBe("convertible");
  expect(car(2010, "Ford", "E-250", "Cargo Van")).toBe("van");
  expect(car(2009, "International", "ProStar", "Truck-Tractor")).toBe("semi");
  expect(car(2004, "Isuzu", "NPR", "Truck")).toBe("box");
  expect(car(2008, "Harley-Davidson", "Dyna", "Motorcycle - Cruiser")).toBe("motorcycle");
});

test("a car without a drawable class has no shape instead of a guess", () => {
  expect(car(2010, "Ford", "Focus", null)).toBeNull();
  expect(car(2012, "IC Corporation", "PB105", "Bus - School Bus")).toBeNull();
  expect(car(2007, "Ford", "E-350", "Incomplete - Cutaway")).toBeNull();
  expect(car(2005, "GMC", "C4500", "Incomplete - Chassis Cab (Single Cab)")).toBeNull();
  expect(car(2003, "Lincoln", "Town Car", "Limousine")).toBeNull();
});

test("models NHTSA files oddly keep the shape people know", () => {
  const suv = "Sport Utility Vehicle [SUV]/Multipurpose Vehicle [MPV]";

  expect(car(2010, "Subaru", "Outback", suv)).toBe("wagon");
  expect(car(2002, "Chrysler", "PT Cruiser", suv)).toBe("hatchback");
  expect(car(2006, "Chrysler", "PT Cruiser", "Convertible/Cabriolet")).toBe("convertible");
  expect(car(2005, "Kia", "RIO 5", "Sedan/Saloon")).toBe("hatchback");
  expect(car(1998, "Dodge", "Caravan/Grand Caravan", "Van")).toBe("minivan");
  expect(car(2012, "Dodge", "Grand Caravan", "Cargo Van")).toBe("van");
});

test("a pickup is a crew cab only when its VIN says so", () => {
  expect(pickup("1FTFW1EV0AKA23366", 2010, "Ford", "F-150")).toBe("crew");
  expect(pickup("1FTPW12505FA01374", 2005, "Ford", "F-150")).toBe("crew");
  expect(pickup("1FTEX1E80AFA89539", 2010, "Ford", "F-150")).toBe("pickup");
  expect(pickup("1GCCS19X038102790", 2003, "Chevrolet", "S-10")).toBe("pickup");
  // Chevrolet's code changed in 2007, and NHTSA does not state the cab for these.
  expect(pickup("2GCEK133X81100001", 2008, "Chevrolet", "Silverado 1500")).toBe("pickup");
  // The same letters mean nothing in a VIN from another model year.
  expect(pickup("1FTFW1EV0AKA23366", 2011, "Ford", "F-150")).toBe("pickup");
  expect(car(2010, "Ford", "F-150", "Pickup", "not a vin")).toBe("pickup");
});
