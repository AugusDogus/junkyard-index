import { Schema } from "effect";

/** Exact supplier/store/category controls, shared by the HTP sources. */
export interface HeavyTruckPartsSupplier {
  supplier: string;
  itemCategory: string;
  store?: string;
  title: string;
  location: string;
  attributes: "vin-only" | "vehicle-specs" | "marketplace";
}

export function heavyTruckPartsRecord(config: HeavyTruckPartsSupplier) {
  const store = config.store ?? "1";

  if (
    !/^\d+$/.test(config.supplier) ||
    !/^[1-9]\d*$/.test(store) ||
    !/^[A-Za-z0-9-]+$/.test(config.itemCategory)
  )
    throw new Error("HeavyTruckParts supplier configuration is invalid");

  const query =
    config.attributes === "marketplace" ? "(?:\\?oemnum=(?:\\*|[A-Za-z0-9%._-]+))?" : "";

  function itemId(raw: string): string | null {
    return (
      new RegExp(
        `^https://www\\.heavytruckparts\\.net/item/[A-Za-z0-9%()_-]+/[A-Za-z0-9%()_-]+/${config.itemCategory}/${config.supplier}/${store}/([1-9]\\d{0,9})${query}$`,
      ).exec(raw)?.[1] ?? null
    );
  }

  function boundImage(raw: string, id: string): boolean {
    return new RegExp(
      `^https://webp\\.heavytruckparts\\.net/image/[A-Za-z0-9%()_-]+_${config.itemCategory}_${config.supplier}_${store}_${id}_1\\.webp$`,
      "i",
    ).test(raw);
  }

  const text = (max: number) => Schema.String.check(Schema.isMaxLength(max));

  const nativeRecord = Schema.Struct({
    id: Schema.String.check(Schema.isPattern(/^[1-9]\d{0,9}$/)),
    url: text(1000),
    year: text(10),
    make: text(200),
    model: text(300),
    vin: text(100),
    description: text(2000),
    price: Schema.optionalKey(text(100)),
    imageUrl: Schema.NullOr(text(2000)),
    engine: Schema.optionalKey(Schema.NullOr(text(300))),
    transmission: Schema.optionalKey(Schema.NullOr(text(300))),
  });

  const recordSchema = nativeRecord.check(
    Schema.makeFilter(
      (r) =>
        itemId(r.url) === r.id &&
        (config.attributes === "marketplace"
          ? r.price !== undefined && /^(?:Please Call|\$[\d,]+\.\d{2})$/.test(r.price)
          : r.price === undefined) &&
        (r.imageUrl === null || boundImage(r.imageUrl, r.id)) &&
        (config.attributes !== "vin-only" ||
          (!Object.hasOwn(r, "engine") && !Object.hasOwn(r, "transmission"))),
      { message: "HeavyTruckParts native item or photo join changed" },
    ),
  );

  return { itemId, boundImage, recordSchema };
}

export type HeavyTruckPartsRecord = ReturnType<
  typeof heavyTruckPartsRecord
>["recordSchema"]["Type"];
