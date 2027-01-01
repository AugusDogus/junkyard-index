import { Region } from "./region.ts";

const sharedHosts = new Set([
  "pullapart.com",
  "upullandpay.com",
  "pyp.com",
  "gopullit.com",
  "upullitne.com",
  "upickitaz.com",
  "picknpull.com",
  "lkqpickyourpart.com",
]);

function website(raw: string | null): string | null {
  const url = raw ? URL.parse(raw) : null;

  if (!url || !["https:", "http:"].includes(url.protocol) || url.username || url.password)
    return null;
  const host = url.hostname.replace(/^www\./, "");

  const hostedAutoRecyclerYard =
    url.protocol === "https:" &&
    ((url.hostname === "app.autorecycler.io" &&
      /^\/inventory\/[a-zA-Z0-9_-]+\/?$/.test(url.pathname)) ||
      (url.hostname === "ario.autorecycler.io" &&
        /^\/yard\/[a-zA-Z0-9_-]+\/?$/.test(url.pathname)));

  if (
    !hostedAutoRecyclerYard &&
    ["row52.com", "autorecycler.io"].some(
      (domain) => host === domain || host.endsWith(`.${domain}`),
    )
  )
    return null;

  if (
    sharedHosts.has(host) &&
    (url.pathname === "/" ||
      /^\/(locations|inventory|yard-inventory|search-inventory)\/?$/.test(url.pathname))
  )
    return null;
  url.hash = "";

  return url.href;
}

// Public yard sites supplied by the pinned Hollander, Vander Haag and URG provider configurations.
const configuredWebsites = new Map(
  Object.entries({
    "hollanderstores:leblancsauto": "https://leblancsauto.hollanderstores.com/",
    "hollanderstores:blvdautoparts": "https://blvdautoparts.hollanderstores.com/",
    "hollanderstores:standardauto": "https://standardauto.hollanderstores.com/",
    "hollanderstores:petrillosauto": "https://petrillosauto.hollanderstores.com/",
    "hollanderstores:kirchhaynautopa": "https://kirchhaynautopa.hollanderstores.com/",
    "hollanderstores:piperautoparts": "https://piperautoparts.hollanderstores.com/",
    "hollanderstores:sunlineparts": "https://sunlineparts.hollanderstores.com/",
    "hollanderstores:spilmanautopart": "https://spilmanautopart.hollanderstores.com/",
    "hollanderstores:robertsons": "https://robertsons.hollanderstores.com/",
    "hollanderstores:milfordmotorsus": "https://milfordparts.hollanderstores.com/",
    "hollanderstores:terryvilleauto": "https://terryvilleauto.hollanderstores.com/",
    "hollanderstores:aabcoautoparts": "https://aabcoautoparts.hollanderstores.com/",
    "hollanderstores:flap": "https://flap.hollanderstores.com/",
    "hollanderstores:windyhill": "https://windyhill.hollanderstores.com/",
    "hollanderstores:biloxiauto": "https://biloxiauto.hollanderstores.com/",
    "hollanderstores:rogersauto": "https://rogersauto.hollanderstores.com/",
    "hollanderstores:lamarautosalvag": "https://lamarautosalvag.hollanderstores.com/",
    "hollanderstores:brother": "https://brother.hollanderstores.com/",
    "hollanderstores:aplusparts": "https://aplusparts.hollanderstores.com/",
    "hollanderstores:northverdeauto": "https://northverdeauto.hollanderstores.com/",
    "hollanderstores:bandkautosalvag": "https://bandkautosalvag.hollanderstores.com/",
    "hollanderstores:conrads": "https://conrads.hollanderstores.com/",
    "hollanderstores:rockitopauto": "https://rockitopauto.hollanderstores.com/",
    "hollanderstores:bandmauto": "https://bandmauto.hollanderstores.com/",
    "hollanderstores:nwaupiautoparts": "https://nwaupiautoparts.hollanderstores.com/",
    "hollanderstores:branson": "https://branson.hollanderstores.com/",
    "hollanderstores:paulsouin": "https://paulsouin.hollanderstores.com/",
    "hollanderstores:paulsfwin": "https://paulsfwin.hollanderstores.com/",
    "hollanderstores:paulswvin": "https://paulswvin.hollanderstores.com/",
    "hollanderstores:paulmerin": "https://paulmerin.hollanderstores.com/",
    "hollanderstores:paulslkin": "https://paulslkin.hollanderstores.com/",
    "hollanderstores:paulelkin": "https://paulelkin.hollanderstores.com/",
    "hollanderstores:pauldemin": "https://pauldemin.hollanderstores.com/",
    "hollanderstores:paulsknox": "https://paulsknox.hollanderstores.com/",
    "hollanderstores:paullogin": "https://paullogin.hollanderstores.com/",
    "hollanderstores:macksautoparts": "https://macksautoparts.hollanderstores.com/",
    "hollanderstores:alsautosalvage": "https://alsautosalvage.hollanderstores.com/",
    "hollanderstores:aaautosalvage": "https://aaautosalvage.hollanderstores.com/",
    "hollanderstores:jakesautoparts": "https://jakesautoparts.hollanderstores.com/",
    "hollanderstores:gogoautoparts": "https://gogoautoparts.hollanderstores.com/",
    "hollanderstores:bobbysauto": "https://bobbysauto.hollanderstores.com/",
    "hollanderstores:mstrecycling": "https://mstrecycling.hollanderstores.com/",
    "hollanderstores:foreignusedpart": "https://foreignusedpart.hollanderstores.com/",
    "hollanderstores:mkauto": "https://mkauto.hollanderstores.com/",
    "hollanderstores:hartsparts": "https://hartsparts.hollanderstores.com/",
    "hollanderstores:veldmans": "https://veldmans.hollanderstores.com/",
    "hollanderstores:davissalvageky": "https://davissalvageky.hollanderstores.com/",
    "hollanderstores:champion": "https://champion.hollanderstores.com/",
    "hollanderstores:rainbowauto": "https://rainbowauto.hollanderstores.com/",
    "hollanderstores:pascoauto": "https://pascoauto.hollanderstores.com/",
    "hollanderstores:awcaw": "https://awcaw.hollanderstores.com/",
    "hollanderstores:strickerauto": "https://strickerauto.hollanderstores.com/",
    "hollanderstores:a1nm": "https://a1nm.hollanderstores.com/",
    "hollanderstores:hsaw": "https://hsaw.hollanderstores.com/",
    "hollanderstores:mwas": "https://mwas.hollanderstores.com/",
    "hollanderstores:kramers": "https://kramers.hollanderstores.com/",
    "hollanderstores:florasauto": "https://florasauto.hollanderstores.com/",
    "hollanderstores:tvilleauto": "https://tvilleauto.hollanderstores.com/",
    "hollanderstores:rowlanut": "https://rowlanut.hollanderstores.com/",
    "hollanderstores:allsmallauto": "https://allsmallauto.hollanderstores.com/",
    "hollanderstores:crossroid": "https://crossroid.hollanderstores.com/",
    "hollanderstores:paradiseautopar": "https://paradiseautopar.hollanderstores.com/",
    "hollanderstores:waugh": "https://waugh.hollanderstores.com/",
    "hollanderstores:autorecycling": "https://autorecycling.hollanderstores.com/",
    "hollanderstores:autoworld": "https://autoworld.hollanderstores.com/",
    "hollanderstores:aceautoparts": "https://aceautoparts.hollanderstores.com/",
    "hollanderstores:bluelicktruck": "https://bluelicktruck.hollanderstores.com/",
    "hollanderstores:aadco": "https://aadco.hollanderstores.com/",
    "hollanderstores:allstarautopart": "https://allstarautopart.hollanderstores.com/",
    "hollanderstores:canddautopart": "https://canddautopart.hollanderstores.com/",
    "hollanderstores:vatchers": "https://vatchers.hollanderstores.com/",
    "hollanderstores:riteway": "https://riteway.hollanderstores.com/",
    "vanderhaags:sioux-falls":
      "https://www.vanderhaags.com/locationtemplate.php?store=Sioux%20Falls",
    "vanderhaags:spencer": "https://www.vanderhaags.com/locationtemplate.php?store=Spencer",
    "vanderhaags:des-moines": "https://www.vanderhaags.com/locationtemplate.php?store=Des%20Moines",
    "vanderhaags:council-bluffs":
      "https://www.vanderhaags.com/locationtemplate.php?store=Council%20Bluffs",
    "vanderhaags:kansas-city":
      "https://www.vanderhaags.com/locationtemplate.php?store=Kansas%20City",
    "vanderhaags:winamac": "https://www.vanderhaags.com/locationtemplate.php?store=Winamac",
    "vanderhaags:london": "https://www.vanderhaags.com/locationtemplate.php?store=Columbus",
    "urgiis:eagle-martinsburg": "https://eagleautopart.com/",
    "urgiis:linders": "https://lindersparts.com/",
    "urgiis:chuckran": "https://chuckransautoparts.com/",
    "urgiis:ace-st-paul": "https://www.ace-autoparts.com/",
    "urgiis:chucks": "https://chucksautosalvageinc.com/",
    "urgiis:higgins": "https://higginsauto.com/",
    "urgiis:lambert": "https://www.lambertsalvage.com/",
    "urgiis:norbs": "https://norbsauto.com/",
    "urgiis:stroud": "https://www.rstroud.com/",
    "urgiis:united": "https://unitedautorecyclers.com/",
    "urgiis:ace-iowa": "https://aceautorecyclers.com/",
    "urgiis:lentini-ringoes": "https://www.las-parts.com/",
    "urgiis:lentini-port-murray": "https://www.las-parts.com/",
    "urgiis:dings": "https://dingsautoparts.com/",
    "urgiis:premier": "https://premierauto-parts.com/",
    "urgiis:junior-sinn": "https://www.juniorsinnautoparts.com/",
    "urgiis:az": "https://a-zautoparts.com/",
    "urgiis:tilghmans": "https://tilghmansautoparts.com/",
    "urgiis:fitz": "https://www.fitzautoparts.com/",
  }),
);

export type YardWebsite = { kind: "yard" | "provider"; href: string };

const providerWebsites = new Map<string, string>([
  ["pyp", "https://www.pyp.com/locations/"],
  ["pullapart", "https://www.pullapart.com/locations/"],
  ["gopullit", "https://gopullit.com/"],
  ["pullnsave", "https://www.pullnsave.com/"],
  ["tearapart", "https://tearapart.com/"],
  ["upullitne", "https://upullitne.com/"],
  ["upickitaz", "https://upickitaz.com/"],
  ["genesismetalrecycling", "https://genesismetalrecycling.com/"],
  ["wangelinsparts", "https://wangelinsparts.com/"],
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
  ["thoroldauto", "https://thoroldauto.com/"],
  ["paulthin", "https://www.paulsautosalvage.com/terre-haute-location"],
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
  ["rivervalley", "https://rivervalleytruckparts.com/new-arrivals/?f-condition=nw"],
  ["upullitdavie", "https://upullitdavie.com/"],
]);

export function pypYardWebsite(raw: string | null | undefined, code: string): string | null {
  const url = raw ? URL.parse(raw, "https://www.pyp.com") : null;

  if (
    !url ||
    !["www.pyp.com", "pyp.com", "www.lkqpickyourpart.com", "lkqpickyourpart.com"].includes(
      url.hostname,
    ) ||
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
  else if (yardInventory?.[1]) url.pathname = `/yard-inventory/${yardInventory[1]}`;
  else if (!/^\/locations\/[a-z]{2}\/[a-z0-9-]+\/[a-zA-Z0-9%-]+\/?$/.test(url.pathname))
    return null;
  url.hash = "";
  url.search = "";

  return website(url.href);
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
      : website(yard.websiteUrl ?? null);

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
    const upp = yard.operator === "U-Pull-&-Pay" || /^U-Pull-&-Pay\s*-/i.test(yard.name);
    const pap = yard.operator === "Pull-A-Part" || /^Pull-A-Part\s*-/i.test(yard.name);

    const name = yard.name
      .replace(/^(?:Pull-A-Part|U-Pull-&-Pay)\s*-\s*/i, "")
      .toLowerCase()
      .replace(/\s+/g, "-");

    const region = Region.fromAbbr(yard.state);
    // The public location directory uses s-carolina, not south-carolina.
    const state = region?.abbr === "SC" ? "s-carolina" : region?.slug;

    if ((upp || pap) && state && /^[a-z-]+$/.test(name))
      return {
        kind: "yard",
        href: `https://www.${upp ? "upullandpay" : "pullapart"}.com/locations/${state}/${name}/`,
      };
  }

  if (yard.source === "vinplus") {
    const slugs = new Map(
      Object.entries({
        pocatello: "u-pull-auto-parts-pocatello",
        ryans: "ryans",
        "sterling-heights": "us-auto-supply",
        hinesville: "yourpart",
        killeen: "195-used-auto-parts",
        lubbock: "pick-ur-part",
        indianapolis: "indy-u-pull-it",
      }),
    );

    const slug = slugs.get(yard.code);

    if (slug)
      return {
        kind: "yard",
        href: `https://vinplus.texnrewards.com/parts/${slug}`,
      };
  }

  const configured = configuredWebsites.get(yard.source + ":" + yard.code);

  if (configured) {
    const href = website(configured);

    return href ? { kind: "yard", href } : null;
  }

  const provider = providerWebsites.get(yard.source);

  return provider ? { kind: "provider", href: provider } : null;
}
