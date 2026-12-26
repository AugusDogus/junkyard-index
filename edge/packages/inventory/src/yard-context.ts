import { milesBetween } from "./distance.ts";
import { Schema } from "effect";
import { DormantYard } from "./dormant-yard.ts";
import { IngestionSource } from "./source.ts";
import { catalogVisibility } from "./source-visibility.ts";
import { YardAddress } from "./yard-address.ts";
import { YardBrand } from "./yard-brand.ts";
import { YardName } from "./yard-name.ts";
import { YardPath } from "./yard-path.ts";
import { YardService } from "./yard-service.ts";
import { resolveYardWebsite } from "./yard-website.ts";
import { YardDirectoryCapture, timestamp } from "./yard-directory.ts";

const text = Schema.NullOr(Schema.String);
const lat = Schema.Finite.check(Schema.isBetween({ minimum: -90, maximum: 90 }));
const lng = Schema.Finite.check(Schema.isBetween({ minimum: -180, maximum: 180 }));

export const YardContextInput = Schema.Struct({
  source: IngestionSource,
  code: Schema.NonEmptyString,
  name: Schema.String,
  city: Schema.String,
  state: Schema.String,
  lat,
  lng,
  count: Schema.Natural,
  inventoryUrl: text,
  publishedAt: Schema.NullOr(timestamp),
  departedAt: Schema.NullOr(timestamp),
  metadata: Schema.NullOr(
    Schema.Struct({
      name: Schema.String,
      city: Schema.String,
      state: Schema.String,
      operator: text,
      address: text,
      postalCode: text,
      lat: Schema.NullOr(lat),
      lng: Schema.NullOr(lng),
      websiteUrl: text,
      phone: text,
    }),
  ),
  check: Schema.NullOr(
    Schema.Struct({ at: Schema.NullOr(timestamp), lastArrivalAt: Schema.NullOr(timestamp) }),
  ),
});

function details(row: typeof YardContextInput.Type) {
  const { metadata } = row;

  const city = metadata?.city ?? row.city,
    state = metadata?.state ?? row.state,
    operator = metadata?.operator ?? null;

  const name = YardName.resolve({ ...row, name: metadata?.name ?? row.name, city, operator });

  const { address, postalCode } = YardAddress.normalize({
    address: metadata?.address ?? null,
    postalCode: metadata?.postalCode ?? null,
    city,
    state,
  });

  const coords =
    metadata &&
    metadata.lat !== null &&
    metadata.lng !== null &&
    (metadata.lat !== 0 || metadata.lng !== 0)
      ? { lat: metadata.lat, lng: metadata.lng }
      : { lat: row.lat, lng: row.lng };

  const destination = [name, address, city, state, postalCode].filter(Boolean).join(", ");

  const daddr = (address ? [address, city, state, postalCode] : [name, city, state])
    .filter(Boolean)
    .join(", ");

  return {
    source: row.source,
    code: row.code,
    name,
    city,
    state,
    operator,
    ...coords,
    address,
    postalCode,
    phone: metadata?.phone ?? null,
    website: resolveYardWebsite({
      ...row,
      name,
      state,
      operator,
      websiteUrl: metadata?.websiteUrl ?? null,
    }),
    mapsUrl: "https://www.google.com/maps/dir/?" + new URLSearchParams({ api: "1", destination }),
    appleMapsUrl: "https://maps.apple.com/?" + new URLSearchParams({ daddr, q: name }),
    service: YardService.label(YardService.resolve(row.source, row.code)),
    headline: YardName.headline(name, operator),
    count: row.count,
    check: row.check,
    publishedAt: row.publishedAt,
    departedAt: row.departedAt,
  };
}

type DirectoryFacts = Pick<
  typeof YardDirectoryCapture.Type,
  "capturedAt" | "publications" | "ownerHidden"
>;

function contexts(inputs: readonly (typeof YardContextInput.Type)[], facts: DirectoryFacts) {
  const liveConfirmations = inputs.flatMap((row) =>
    row.departedAt === null
      ? [
          {
            source: row.source,
            code: row.code,
            confirmedAt: row.check ? (row.check.at ?? row.publishedAt) : row.publishedAt,
          },
        ]
      : [],
  );

  const { isYardHidden } = catalogVisibility(
    facts.capturedAt,
    facts.publications,
    facts.ownerHidden,
    liveConfirmations.length > 0 ? liveConfirmations : undefined,
  );

  const permitted = inputs.flatMap((row) =>
    row.source !== "upullitne" &&
    row.source !== "brandywine" &&
    !facts.ownerHidden.includes(row.source)
      ? [details(row)]
      : [],
  );

  const listed = permitted.filter((y) => y.departedAt === null && !isYardHidden(y.source, y.code));
  const paths = YardPath.assign(listed);

  const active = listed.flatMap((yard) => {
    const path = paths.get(YardPath.key(yard));

    return path ? [{ ...yard, path, dormant: null }] : [];
  });

  const inactive = permitted.flatMap<(typeof permitted)[number] & { dormant: DormantYard }>(
    (yard) => {
      if (yard.departedAt !== null)
        return [
          {
            ...yard,
            count: 0,
            dormant: { kind: "emptied", since: new Date(yard.departedAt).toISOString() },
          },
        ];

      const sinceAt = yard.check?.at ?? yard.publishedAt;

      if (isYardHidden(yard.source, yard.code) && sinceAt !== null)
        return [
          {
            ...yard,
            count: 0,
            dormant: { kind: "unconfirmed", since: new Date(sinceAt).toISOString() },
          },
        ];

      return [];
    },
  );

  const dormant = DormantYard.pages(listed, inactive, facts.capturedAt);
  const chains = YardBrand.chains(active);
  const sourceDates = new Map(facts.publications.map((row) => [row.source, row.publishedAt]));

  return [...active, ...dormant].map((yard) => {
    const brand = YardBrand.of(yard);

    const chain = yard.dormant
      ? chains.find((c) => c.slug === brand?.slug)
      : chains.find((c) => c.yards.some((member) => member.path.href === yard.path.href));

    const nearby = active
      .flatMap((other) =>
        other.path.href !== yard.path.href
          ? [
              {
                href: other.path.href,
                name: other.headline,
                city: other.city,
                state: other.state,
                count: other.count,
                miles: milesBetween(yard, other),
              },
            ]
          : [],
      )
      .sort((a, b) => a.miles - b.miles)
      .slice(0, 6);

    return {
      yard,
      nearby,
      checkedAt: yard.check
        ? yard.check.at
        : (yard.publishedAt ?? sourceDates.get(yard.source) ?? null),
      checkUnknown: yard.check?.at === null,
      chain: chain ? { name: chain.name, href: chain.href, yards: chain.yards.length } : null,
    };
  });
}

export const YardContext = { details, contexts } as const;
