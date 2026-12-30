import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { findContactDetails, removeContactDetails, type ContactKind } from "./contact-details.ts";

// All made up, in the way people write about parts.
const FINE = [
  // Part numbers, with and without separators
  "OEM part number 63117419633",
  "8651009710",
  "Looking for 2048205659 or the later 2048205661",
  "Part # 512-555-0134 is stamped on the back",
  "P/N 204-820-5659, also sold as 204-820-5661 OEM 204-820-5662",
  "89661-04530 or 89661-04531",
  "FL3Z-13008-A and FL3Z-13008-B",
  "33100-TBA-A01",
  "A 204 906 45 00",
  "0 280 155 968 injectors, set of 8",
  "GM 213-4573 sensor",
  "68043138AB replaces 68043138AA",
  "Casting 3970008, Hollander 591-02345",
  "interchange 646-250-4411",
  // VINs and stock numbers
  "Ref WBA8B9G56JNU12345",
  "VIN 1FTFW1ET5DFC10312 has one",
  "last 8 are JNU12345",
  "Stock 1287-72546, row 14",
  "stock # 204-315-1287",
  "STK BWAP081798",
  // Years, mileage, sizes and dates
  "Fits 2004-2008 F-150, 2006 2007 2008 Mark LT",
  "fits 325 330 2006",
  "fits 325 328 2006",
  "Donor has 187,000 miles",
  "185000 mi, ran when parked 12/30/2026",
  "LT275/65R18 and 225 60 16",
  "P265/70R17 113S",
  "35x12.50R17",
  "Going 2026-12-30 around 10:30",
  "5x114.3 bolt pattern, 73.1 bore",
  // Prices, amounts and @
  "2 @ $40",
  "2@40 or 3 @ 35 each",
  "4 @ 25.00 shipped",
  "$150 plus $35 shipping, $185 total",
  "Will pay cash for clean ones",
  "cash is fine at the yard",
  "I'm @ the yard tomorrow",
  "will be @pullapart Saturday",
  "pulling it @wrenchapart around noon",
  // Words that also name an app or a contact
  "Signal: amber side only",
  "turn signal is cracked",
  "ig: coil and module",
  "snap ring: outer one only",
  "Include the phone module 8651009710",
  "telephone control unit 8T0862335",
  "Text on the label is 8651009710 I think",
  "I can call the yard to check row 12",
  "message me here with questions",
  "Discord tan leather",
  "facebook marketplace has them for $300",
  "Fuel cell 2048205659",
  "Contact patch on the pads is 80%",
  "contact 2 pins on connector 9250",
  // Links that show a part or a car, not a person
  "Same as https://www.ebay.com/itm/123456789012",
  "diagram: https://parts.example.com/bmw/63-11-7-419-633",
  "listed on junkyardindex.com/vehicle/abc",
  "saw one on facebook.com",
  // Places
  "Austin, TX 78701-1234",
  "Yard is off I-35 at exit 234",
  "Row 214, space 315",
  "Pick-n-Pull Austin 2",
  "Wrench-A-Part 512",
  "M Sport / King Ranch 4x4",
] as const;

const CAUGHT: readonly (readonly [string, ContactKind, string])[] = [
  ["Call me at 512-555-0134", "phone", "512-555-0134"],
  ["(512) 555-0134", "phone", "(512) 555-0134"],
  ["(512)555-0134 works too", "phone", "(512)555-0134"],
  ["512.555.0134", "phone", "512.555.0134"],
  ["512 555 0134", "phone", "512 555 0134"],
  ["+1 512-555-0134", "phone", "+1 512-555-0134"],
  ["1-512-555-0134 after 5", "phone", "1-512-555-0134"],
  ["text 5125550134", "phone", "5125550134"],
  ["Text me @ 5125550134.", "phone", "5125550134"],
  ["my number is 5125550134", "phone", "5125550134"],
  ["my cell: 5125550134", "phone", "5125550134"],
  ["5125550134 call or text", "phone", "5125550134"],
  ["5125550134, text me", "phone", "5125550134"],
  ["Phone: 5125550134", "phone", "5125550134"],
  ["call or text 512 5550134", "phone", "512 5550134"],
  ["whatsapp +44 20 7183 8750", "phone", "+44 20 7183 8750"],
  ["Part 63117419633, call 512-555-0134", "phone", "512-555-0134"],
  ["email rob.b+parts@example.com please", "email", "rob.b+parts@example.com"],
  ["ROB@EXAMPLE.CO.UK", "email", "ROB@EXAMPLE.CO.UK"],
  ["rob at gmail.com", "email", "rob at gmail.com"],
  ["https://www.facebook.com/robs.parts", "link", "https://www.facebook.com/robs.parts"],
  ["go to fb.com/robsparts.", "link", "fb.com/robsparts"],
  ["wa.me/15125550134", "link", "wa.me/15125550134"],
  ["pay me: https://cash.app/$robsparts", "link", "https://cash.app/$robsparts"],
  ["join discord.gg/abc123", "link", "discord.gg/abc123"],
  ["IG @robsparts", "handle", "@robsparts"],
  ["dm me @robsparts", "handle", "@robsparts"],
  ["my insta is robsparts", "handle", "robsparts"],
  ["insta: robs_parts", "handle", "robs_parts"],
  ["venmo @rob-parts", "handle", "@rob-parts"],
  ["cashapp $robsparts", "handle", "$robsparts"],
  ["@robs_parts99", "handle", "@robs_parts99"],
];

test("ordinary messages about parts pass", () => {
  const stopped = FINE.flatMap((text) =>
    findContactDetails(text).map((match) => `${text} => ${match.kind} ${match.text}`),
  );

  expect(stopped).toEqual([]);
});

test("phone numbers, emails, contact links and usernames are caught exactly", () => {
  for (const [text, kind, found] of CAUGHT) {
    const matches = findContactDetails(text);
    expect({ text, matches: matches.map((match) => [match.kind, match.text]) }).toEqual({
      text,
      matches: [[kind, found]],
    });

    const [match] = matches;
    expect(text.slice(match?.start, match?.end)).toBe(found);
  }
});

const messages = (name: string) =>
  readFileSync(new URL(`./fixtures/contact-details-${name}.txt`, import.meta.url), "utf8")
    .trimEnd()
    .split("\n")
    .map((line) => line.replaceAll("\\n", "\n"));

const isCaught = (text: string) => findContactDetails(text).length > 0;

test("266 more ordinary messages, written by someone else, all pass", () => {
  const ordinary = messages("ordinary");
  expect(ordinary).toHaveLength(266);
  expect(ordinary.filter(isCaught)).toEqual([]);
});

test("the messages picked to confuse the check are stopped only where a phone number would look the same", () => {
  expect(messages("tricky").filter(isCaught)).toEqual([
    "phone 2118203185 module out of an E500",
    "Headlight 204-820-5659 for a C300",
    "Mercedes 211 820 3185",
    "wheels +35 18 8.5 5-112 66.6",
    "Call 2118203185 a match and I'll take it",
    "2118203185 cell phone cradle",
    // A yard's number is a phone number too.
    "Yard phone is 313-555-0142, ask for parts counter",
    "Call the yard at 313-555-0142 to hold it",
    "LKQ customer service 1-800-555-0142",
    "instagram: orange2 like paint",
    "Snap: T25 torx",
  ]);
});

test("every plain way to leave contact details is caught, and disguises are left alone", () => {
  const caught = messages("contact").filter(isCaught);

  // Someone set on hiding a number will manage it. Chasing that would stop ordinary messages.
  expect(caught).toHaveLength(46);

  for (const text of [
    "text 3135550142 when its pulled",
    "cel 313 555 0142 llame despues de las 5",
    "llámame al 313-555-0142",
    "mi numero es 3135550142",
    "313  555  0142",
    "313–555–0142",
    "email mike.parts@example.com",
    "wa.me/13135550142",
  ])
    expect(caught).toContain(text);
});

test("the advice for each kind of match really gets the message through", () => {
  for (const [stopped, reworded] of [
    ["Headlight 204-820-5659 for a C300", "Headlight part # 204-820-5659 for a C300"],
    ["seen it x@yard.lot row 3", "seen it x at yard.lot row 3"],
    ["same as facebook.com/marketplace/item/1", "same as on facebook.com"],
    ["instagram: orange2 like paint", "instagram orange2 like paint"],
  ] as const) {
    expect(isCaught(stopped)).toBe(true);
    expect(isCaught(reworded)).toBe(false);
  }
});

test("taking details out keeps every other word and leaves nothing to find", () => {
  const cases = [
    ["Going Saturday. Call 512-555-0134 any time.", "Going Saturday. Call any time."],
    ["512-555-0134 Clean tabs, part 63117419633", "Clean tabs, part 63117419633"],
    ["Clean tabs (512-555-0134)", "Clean tabs"],
    ["Clean tabs\nrob@example.com\nNo cracks", "Clean tabs\nNo cracks"],
    ["rob@example.com or 512-555-0134", "or"],
    ["512-555-0134", ""],
    ["2 @ $40, no contact details", "2 @ $40, no contact details"],
  ] as const;

  for (const [text, kept] of cases) expect(removeContactDetails(text)).toBe(kept);

  for (const [text] of CAUGHT) expect(findContactDetails(removeContactDetails(text))).toEqual([]);
});

test("a part number field takes any digits, but not a request to call", () => {
  const reading = { partNumber: true };

  for (const part of ["512-555-0134", "204 820 5659", "63117419633", "A 204 906 45 00"])
    expect(findContactDetails(part, reading)).toEqual([]);

  expect(findContactDetails("call 512-555-0134", reading)).toHaveLength(1);
  expect(findContactDetails("rob@example.com", reading)).toHaveLength(1);
});

test("a long message is read quickly", () => {
  const started = performance.now();

  for (const text of [
    "2".repeat(1500),
    "a.".repeat(750),
    "call me at ".repeat(136),
    "- ".repeat(750),
  ])
    findContactDetails(text);

  expect(performance.now() - started).toBeLessThan(200);
});
