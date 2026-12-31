import { VANDERHAAGS_YARDS } from "~/server/ingestion/vanderhaags-yards";
import { normalizeRegion } from "~/server/ingestion/normalization";
import { HOLLANDERSTORES_YARDS } from "~/server/ingestion/hollanderstores-yard-metadata";
import { Yard } from "./yard";
import { URGIIS_TENANTS } from "~/server/ingestion/urgiis-configuration";
import { UrgiisTenant } from "~/server/ingestion/urgiis-tenant";

const urgiisYardWebsites = new Map(
  URGIIS_TENANTS.flatMap((tenant) =>
    UrgiisTenant.yards(tenant).map(
      (yard) => [yard.code, yard.websiteUrl] as const,
    ),
  ),
);

export type YardWebsite = { kind: "yard" | "provider"; href: string };

const providerWebsites = new Map<string, string>([
  ["pyp", "https://www.pyp.com/locations/"],
  ["pullapart", "https://www.pullapart.com/locations/"],
  ["gopullit", "https://gopullit.com/"],
  ["pullnsave", "https://www.pullnsave.com/"],
  ["tearapart", "https://tearapart.com/"],
  ["upullitne", "https://upullitne.com/"],
  ["upullrparts", "https://upullrparts.com/contact/"],
  ["wrenchapart", "https://wrenchapart.com/"],
  ["ipullupull", "https://ipullupull.com/locations/"],
  ["upullitwa", "https://go2upullit.com/"],
  ["partsgalore", "https://parts-galore.com/"],
  ["rtp", "https://upullandsave.com/"],
  ["nvpap", "https://nvpap.com/"],
  ["pontiac", "https://u-pullandsave.com/"],
  ["aero", "https://aeroautosalvage.com/"],
  ["vanderhaags", "https://www.vanderhaags.com/map.php"],
  ["chesterfield", "https://chesterfieldauto.com/"],
  ["utpap", "https://utpap.com/"],
  ["tritown", "https://tritownautosalvage.com/cars/"],
  ["midway", "https://midwayupull.com/"],
  ["fenix", "https://fenixupull.com/"],
  ["importapart", "https://importapart.com/blogs/part-outs"],
  ["bigtruckpage", "https://bigtruckpage.com/"],
  ["speedys", "https://parts.speedysgroup.com/partingout/"],
  ["sandw", "https://www.sandwauto.com/locations/u-pull"],
  ["denton", "https://dentonauto.com/"],
  ["beavers", "https://www.beaverscarsalvage.com/"],
  ["harrys", "https://wegotused.com/"],
  ["budget", "https://budgetupullit.com/"],
  ["ipullupullca", "https://ipullupullcanada.ca/"],
  ["standardupic", "https://standardautowreckers.com/"],
  ["weller", "https://www.wellerselfserve.com/"],
  ["picknpullsa", "https://picknpullsa.com/"],
  ["route34", "https://route34upullm.com/"],
  ["cfpickandpay", "https://centralfloridapickandpay.com/"],
  ["jandj", "https://jandjautowrecking.com/"],
  ["ewepullet", "https://ewepullet.com/"],
  ["luckyselfserve", "https://luckyselfserve.com/"],
  ["lomoca", "https://www.lomoca.com/"],
  ["jacksused", "https://www.jacksusedautoparts.com/"],
  ["acepickapart", "https://acepickapart.com/"],
  ["indianriver", "https://indianriverautosalvage.com/"],
  ["scotts", "https://hondapartsused.com/"],
  ["oem", "https://oemautorecyclers.com/"],
  ["dutchers", "https://dutchersinc.com/"],
  ["alsauto", "https://www.alsautosalvagewi.com/latest-inventory"],
  ["chasencars", "https://chasencarsauto.com/"],
  ["weberbrothers", "https://www.weberbrothersauto.com/"],
  ["hawaiiparts", "https://aloha.parts/"],
  ["modernmuscle", "https://modernmusclesalvage.com/"],
  ["carsandparts", "https://www.carsandpartshub.com/"],
  ["spartan", "https://www.spartanauto.parts/"],
  ["oemgarage", "https://oe-mgarage.com/"],
  ["hagerman", "https://hagermanparts.com/"],
  ["kandr", "https://kandrtruckparts.com/"],
  ["jimsimport", "https://jimsimport.com/"],
  ["lonestarimports", "https://www.lonestarimport.com/"],
  ["alshned", "https://alshnedauto.com/"],
  ["cstruck", "https://candstrucksales.com/"],
  ["heavytruckparts", "https://www.heavytruckparts.net/"],
  ["byot", "https://www.byotautoparts.com/"],
  ["allied", "https://alliedautowrecking.com/"],
  ["army", "https://armysauto.com/self-service-inventory/"],
  ["idipull", "https://ifipull.com/inventory/"],
  ["bigd", "https://bigdsalvage.com/inventory/"],
  ["pullsavewa", "http://www.pullandsave.com/home.htm"],
  ["littleton", "https://littletonupullit.com/vehicle-inventory"],
  ["michigantruck", "https://michigantruck.com/trucks/"],
  ["joliet", "https://www.jolietupullit.com/inventory"],
  ["alln1", "https://alln1kc.com/"],
  ["grandpajohns", "https://grandpajohnsautoparts.com/"],
  ["pickers", "https://pickerstxk.com/"],
  ["pipes", "https://www.pipesupullit.net/"],
  ["uwrench", "https://uwrenchandsave.com/"],
  ["millerstown", "http://picapartyard.com/"],
  ["pickapartva", "https://pickapartva.com/"],
  ["mccauley", "https://www.mccauleysauto.com/parts-vehicles"],
  ["rustyhook", "http://salvage.rustyhooktowing.com/"],
  ["aviation", "https://aviationauto.com/"],
  ["chaz", "https://www.chazsauto.com/"],
  ["citymotors", "https://citymotorsparts.com/"],
  ["awap", "https://www.alwholesaleautoparts.com/"],
  ["clearsalvage", "https://clearsalvage.com/vehicle-inventory/"],
  ["aplus", "https://aplusauto.parts/"],
  ["central", "https://centralautoliq.com/"],
  ["northwest", "https://northwestautoparts.com/"],
  ["coutu", "https://www.truckcountry.us/"],
  ["kodak", "https://kodakauto.co/"],
  ["six03", "https://603autosalvage.com/"],
  ["rohner", "https://rohnersautoparts.com/"],
  ["pratt", "https://prattsautosalvage.com/"],
  ["cars4parts", "https://cars4parts.carzrus1.com/"],
  ["meeks", "https://meeksrecycling.com/"],
  ["brandywine", "https://www.brandywineupullit.com/"],
  ["rmmdtp", "https://rmmdtp.com/"],
  ["rightway", "https://rightwayautorecycling.com/"],
  ["ddauto", "https://www.ddautoandsalvage.com/self-service-parts-yard"],
  ["whitebradstreet", "https://white-bradstreet.com/trucks/?f-condition=nw"],
  [
    "rivervalley",
    "https://rivervalleytruckparts.com/new-arrivals/?f-condition=nw",
  ],
  ["upullitdavie", "https://upullitdavie.com/"],
]);

export function pypYardWebsite(
  raw: string | null | undefined,
  code: string,
): string | null {
  const url = raw ? URL.parse(raw, "https://www.pyp.com") : null;
  if (
    !url ||
    ![
      "www.pyp.com",
      "pyp.com",
      "www.lkqpickyourpart.com",
      "lkqpickyourpart.com",
    ].includes(url.hostname) ||
    url.username ||
    url.password ||
    url.protocol !== "https:"
  )
    return null;
  const inventory = /^\/inventory\/([a-z0-9-]+-(\d+))\//.exec(url.pathname);
  const yardInventory =
    /^\/yard-inventory\/(?!prices(?:\/|$)|find-parts(?:\/|$)|contact(?:\/|$))([a-zA-Z0-9%-]+)(?:\/|$)/.exec(
      url.pathname,
    );
  if (inventory?.[2] === code) url.pathname = `/inventory/${inventory[1]}/`;
  else if (yardInventory?.[1]) {
    url.pathname = `/yard-inventory/${yardInventory[1]}`;
  } else if (
    !/^\/locations\/[a-z]{2}\/[a-z0-9-]+\/[a-zA-Z0-9%-]+\/?$/.test(url.pathname)
  )
    return null;
  url.hash = "";
  url.search = "";
  return Yard.website(url.href);
}

type WebsiteYard = {
  source: string;
  code: string;
  name: string;
  state: string;
  operator?: string | null;
  websiteUrl?: string | null;
  inventoryUrl?: string | null;
};

export function resolveYardWebsite(yard: WebsiteYard): YardWebsite | null {
  const stored =
    yard.source === "pyp"
      ? pypYardWebsite(yard.websiteUrl, yard.code)
      : Yard.website(yard.websiteUrl ?? null);
  if (stored)
    return {
      kind:
        stored === providerWebsites.get(yard.source) &&
        !["partsgalore", "upullitdavie"].includes(yard.source)
          ? "provider"
          : "yard",
      href: stored,
    };
  if (yard.source === "pyp") {
    const inventory = pypYardWebsite(yard.inventoryUrl, yard.code);
    if (inventory) return { kind: "yard", href: inventory };
  }
  if (yard.source === "pullapart") {
    const upp =
      yard.operator === "U-Pull-&-Pay" || /^U-Pull-&-Pay\s*-/i.test(yard.name);
    const pap =
      yard.operator === "Pull-A-Part" || /^Pull-A-Part\s*-/i.test(yard.name);
    const name = yard.name
      .replace(/^(?:Pull-A-Part|U-Pull-&-Pay)\s*-\s*/i, "")
      .toLowerCase()
      .replace(/\s+/g, "-");
    const region = normalizeRegion(yard.state);
    // The public location directory uses s-carolina, not south-carolina.
    const state =
      region.stateAbbr === "SC"
        ? "s-carolina"
        : region.state.toLowerCase().replace(/\s+/g, "-");
    if ((upp || pap) && region.stateAbbr && /^[a-z-]+$/.test(name))
      return {
        kind: "yard",
        href: `https://www.${upp ? "upullandpay" : "pullapart"}.com/locations/${state}/${name}/`,
      };
  }
  if (yard.source === "hollanderstores") {
    const tenant = HOLLANDERSTORES_YARDS.find(
      (item) => item.code === yard.code,
    );
    if (tenant) return { kind: "yard", href: tenant.websiteUrl };
  }
  if (yard.source === "vinplus") {
    const slugs: Record<string, string> = {
      pocatello: "u-pull-auto-parts-pocatello",
      ryans: "ryans",
      "sterling-heights": "us-auto-supply",
      hinesville: "yourpart",
      killeen: "195-used-auto-parts",
      lubbock: "pick-ur-part",
      indianapolis: "indy-u-pull-it",
    };
    const slug = slugs[yard.code];
    if (slug)
      return {
        kind: "yard",
        href: `https://vinplus.texnrewards.com/parts/${slug}`,
      };
  }
  if (yard.source === "vanderhaags") {
    const href = VANDERHAAGS_YARDS.find((y) => y.yard.code === yard.code)?.yard
      .websiteUrl;
    if (href) return { kind: "yard", href };
  }
  if (yard.source === "urgiis") {
    const href = Yard.website(urgiisYardWebsites.get(yard.code) ?? null);
    return href ? { kind: "yard", href } : null;
  }
  const provider = providerWebsites.get(yard.source);
  return provider ? { kind: "provider", href: provider } : null;
}
