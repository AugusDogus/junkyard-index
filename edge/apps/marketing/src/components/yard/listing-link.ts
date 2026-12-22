import type { IngestionSource } from "@junkyard-index/inventory/source";

const manualSearchUrls: Partial<Record<IngestionSource, string>> = {
  alsauto: "https://www.alsautosalvagewi.com/latest-inventory",
  chasencars: "https://chasencarsauto.com/inventory/",
  sandw: "https://www.sandwauto.com/inventory-search",
  indianriver: "https://indianriverautosalvage.com/inventory-3/",
  upullitne: "https://upullitne.com/search-inventory/",
  pullnsave: "https://www.pullnsave.com/inventory/",
  tearapart: "https://tearapart.com/inventory/",
  upullrparts: "https://upullrparts.com/inventory/",
  partsgalore: "https://parts-galore.com/inventory/",
  nvpap: "https://nvpap.com/part-interchange.html",
  aero: "https://aeroautosalvage.com/vehicle-inventory/",
  meeks: "https://meeksrecycling.com/pic-and-pull/",
  chesterfield: "https://chesterfieldauto.com/search-our-inventory-by-location",
  midway: "https://midwayupull.com/inventory/",
  ddauto: "https://dd-auto-parts-cars.glide.page/dl/17171d",
  army: "https://armysauto.com/self-service-inventory/",
  idipull: "https://ifipull.com/inventory/",
  bigd: "https://bigdsalvage.com/inventory/",
  harrys: "https://wegotused.com/our-inventory/",
  ipullupullca: "https://ipullupullcanada.ca/inventory-pricing/",
  littleton: "https://littletonupullit.com/vehicle-inventory",
  joliet: "https://www.jolietupullit.com/inventory",
  pickers: "https://pickerstxk.com/Home/Inventory",
  pipes: "https://www.pipesupullit.net/Home/Inventory",
  uwrench: "https://uwrenchandsave.com/inventory/",
  millerstown: "http://picapartyard.com/vehicles-on-premises/",
  pickapartva: "https://pickapartva.com/inventory/ANY/ANY/?k=1&id=ANY",
  standardupic: "https://standardautowreckers.com/upic-inventory/",
  picknpullsa: "https://picknpullsa.com/inventory",
  route34: "https://route34upullm.com/inventory/",
  cfpickandpay: "https://centralfloridapickandpay.com/vehicle-inventory/",
};

export function listingLink(vehicle: { source: IngestionSource; detailsUrl: string | null }) {
  const yardUrl = vehicle.detailsUrl?.trim();

  if (
    vehicle.source === "vinplus" &&
    yardUrl === "https://vinplus.texnrewards.com/parts/u-pull-auto-parts-pocatello"
  ) {
    return null;
  }

  if (
    vehicle.source === "vinplus" &&
    yardUrl &&
    /^https:\/\/vinplus\.texnrewards\.com\/parts\/(ryans|us-auto-supply|yourpart|195-used-auto-parts|pick-ur-part|indy-u-pull-it)$/.test(
      yardUrl,
    )
  ) {
    return null;
  }

  if (vehicle.source === "budget" || manualSearchUrls[vehicle.source]) return null;

  if (
    vehicle.source === "byot" &&
    vehicle.detailsUrl &&
    /^https:\/\/www\.byotautoparts\.com\/locations\/(waco|bryan-college-station|beaumont|baton-rouge|jackson-ms)\/inventory\/$/.test(
      vehicle.detailsUrl,
    )
  ) {
    return null;
  }

  return yardUrl && URL.canParse(yardUrl) && /^https?:\/\//iu.test(yardUrl) ? yardUrl : null;
}
