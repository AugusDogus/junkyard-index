// Active sources in the pinned reconciliation priority list.
// Retired sources can transfer a VIN even while its last listing is live.
const aboveWrenchApart = [
  "row52",
  "pyp",
  "pullapart",
  "upullitdavie",
  "gopullit",
  "pullnsave",
  "tearapart",
];

const abovePartsGalore = [
  ...aboveWrenchApart,
  "wrenchapart",
  "upullrparts",
  "ipullupull",
  "upullitwa",
];

const aboveChesterfield = [
  ...abovePartsGalore,
  "partsgalore",
  "rtp",
  "nvpap",
  "pontiac",
  "aero",
  "vanderhaags",
];

const aboveArmy = [
  ...aboveChesterfield,
  "chesterfield",
  "utpap",
  "tritown",
  "whitebradstreet",
  "midway",
  "rightway",
  "ddauto",
  "rivervalley",
  "fenix",
  "importapart",
];

const aboveNorthwest = [
  ...aboveArmy,
  "army",
  "idipull",
  "bigd",
  "pullsavewa",
  "littleton",
  "michigantruck",
  "joliet",
  "alln1",
  "grandpajohns",
  "pickers",
  "pipes",
  "uwrench",
  "millerstown",
  "pickapartva",
  "mccauley",
  "rustyhook",
  "aviation",
  "chaz",
  "citymotors",
  "awap",
  "clearsalvage",
  "aplus",
  "central",
];

const abovePratt = [...aboveNorthwest, "northwest", "coutu", "kodak", "six03", "rohner"];

const aboveCalton = [...abovePratt, "pratt", "cars4parts", "meeks", "rmmdtp"];

const higherPriority = new Set([
  ...aboveCalton,
  "calton",
  "bigtruckpage",
  "speedys",
  "sandw",
  "denton",
  "beavers",
  "indianriver",
  "scotts",
  "oem",
  "dutchers",
  "alsauto",
  "chasencars",
  "weberbrothers",
  "hawaiiparts",
  "modernmuscle",
  "carsandparts",
  "spartan",
  "oemgarage",
  "hagerman",
  "kandr",
  "jimsimport",
  "lonestarimports",
]);

// Verified AutoRecycler organizations whose inventory is now owned by direct providers.
const retiredMirrorYards = new Set([
  "1761169592468x394558876247902400",
  "1729734766990x950099823086187300",
  "1729734766093x340198914988167880",
  "1729734766535x427413633759663500",
  "1729734765104x535405133894433660",
  "1729734768283x592117435094416500",
  "1729734764662x232536945531569570",
  "1729734764195x109900838604892300",
  "1729734763657x870281075279977200",
  "1729734765576x140464582636548050",
  "1729734763257x684941304085489500",
  "1729734767394x763899678894703500",
  "1729734767860x176607785988997630",
  "1761071937027x514174316460297860",
  "1761071936874x713046217845783900",
  "1761071937073x771631222664628200",
  "1761071936989x914699093015752600",
  "1761069152080x996853889979226500",
  "1761071936914x994987077933516800",
  "1761071936799x270770136291979650",
  "1761071936758x445900678572385340",
  "1761071936952x676404213301774700",
  "1757515768480x772759259987457800",
]);

export function keepsWrenchApartVin(source: string) {
  return aboveWrenchApart.includes(source);
}

export function keepsIPullUPullVin(source: string) {
  return (
    aboveWrenchApart.includes(source) ||
    source === "upullitne" ||
    source === "wrenchapart" ||
    source === "upullrparts"
  );
}

const additionalAboveByot = new Set([
  "upullitne",
  "brandywine",
  "alshned",
  "hollanderstores",
  "cstruck",
  "allied",
]);

export function keepsByotVin(source: string) {
  return higherPriority.has(source) || additionalAboveByot.has(source);
}

export function keepsPartsGaloreVin(source: string) {
  return abovePartsGalore.includes(source);
}

export function keepsArmyVin(source: string) {
  return aboveArmy.includes(source);
}

export function keepsChesterfieldVin(source: string) {
  return aboveChesterfield.includes(source);
}

export function keepsNorthwestVin(source: string) {
  return aboveNorthwest.includes(source);
}

export function keepsPrattVin(source: string) {
  return source === "upullitne" || abovePratt.includes(source);
}

export function keepsCaltonVin(source: string) {
  return aboveCalton.includes(source);
}

export function keepsBristolVin(source: string, missingSince: number | null) {
  return missingSince === null && higherPriority.has(source);
}

export function isRetiredMirror(source: string, code: string) {
  return (
    source === "autorecycler" && retiredMirrorYards.has(code.trim().replace(/^\d+__LOOKUP__/, ""))
  );
}
