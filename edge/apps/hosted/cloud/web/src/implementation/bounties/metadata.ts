import { type BountyStatus, formatUsd } from "@junkyard-index/hosted-cloud-web/bounties";
import {
  bountyOgImageUrl,
  formatCityState,
  socialCardUrl,
} from "@junkyard-index/marketing/social-card";

const siteOrigin = "https://junkyardindex.com";
const defaultTitle = "Parts-Puller Bounty Board | Junkyard Index";

const defaultDescription =
  "Post a salvage part bounty or earn pull bounties at local self-service yards. Every bounty automatically matches live vehicles across hundreds of salvage yards.";

const canonical = `${siteOrigin}/bounties`;
const defaultImage = socialCardUrl;
const defaultImageAlt = "Junkyard Index: post or claim local salvage part pull bounties";

const structuredData = JSON.stringify({
  "@context": "https://schema.org",
  "@graph": [
    {
      "@type": "BreadcrumbList",
      itemListElement: [
        { "@type": "ListItem", position: 1, name: "Home", item: siteOrigin },
        {
          "@type": "ListItem",
          position: 2,
          name: "Parts-Puller Bounty Board",
          item: canonical,
        },
      ],
    },
    {
      "@type": "WebPage",
      "@id": `${canonical}#webpage`,
      url: canonical,
      name: defaultTitle,
      description: defaultDescription,
      isPartOf: { "@id": `${siteOrigin}/#website` },
    },
  ],
}).replaceAll("<", "\\u003c");

export interface FocusedBountyMetadata {
  readonly id: string;
  readonly status: BountyStatus;
  readonly partName: string;
  readonly yearMin: number;
  readonly yearMax: number;
  readonly make: string;
  readonly model: string;
  readonly bountyCents: number;
  readonly destinationCity: string | null;
  readonly destinationState: string | null;
}

export function bountiesHead(parameterized: boolean, focusedBounty?: FocusedBountyMetadata | null) {
  let title = defaultTitle;
  let description = defaultDescription;
  let ogUrl = canonical;
  let image = defaultImage;
  let imageAlt = defaultImageAlt;

  if (focusedBounty) {
    const payout = formatUsd(focusedBounty.bountyCents);

    const years =
      focusedBounty.yearMin === focusedBounty.yearMax
        ? String(focusedBounty.yearMin)
        : `${focusedBounty.yearMin}-${focusedBounty.yearMax}`;

    const vehicle = `${years} ${focusedBounty.make.trim()} ${focusedBounty.model.trim()}`;
    const part = focusedBounty.partName.trim();

    const location = formatCityState(focusedBounty.destinationCity, focusedBounty.destinationState);

    ogUrl = `${canonical}?bounty=${encodeURIComponent(focusedBounty.id)}`;
    image = bountyOgImageUrl(focusedBounty.id, focusedBounty);

    if (focusedBounty.status === "open") {
      title = `${payout} Bounty: ${part} (${vehicle}) | Junkyard Index`;
      description = `${payout} bounty for a ${part} (${vehicle})${location ? ` in ${location}` : ""} on Junkyard Index.`;
      imageAlt = `${payout} bounty for ${part} (${vehicle})`;
    } else {
      title = `Part request: ${vehicle} ${part} | Junkyard Index`;
      description = `Part request: ${vehicle} ${part}${location ? ` (${location})` : ""} on Junkyard Index.`;
      imageAlt = `Part request: ${vehicle} ${part}`;
    }
  }

  return {
    links: [{ rel: "canonical", href: canonical }],
    meta: [
      { title },
      { name: "description", content: description },
      { name: "author", content: "Junkyard Index" },
      { name: "creator", content: "Junkyard Index" },
      {
        name: "keywords",
        content:
          "salvage part puller,junkyard part bounty,u-pull-it part puller,pull and ship auto parts,self-service salvage yard,used car parts,junkyard index",
      },
      { name: "robots", content: parameterized ? "noindex, follow" : "index, follow" },
      ...(parameterized
        ? []
        : [
            {
              name: "googlebot",
              content:
                "index, follow, max-video-preview:-1, max-image-preview:large, max-snippet:-1",
            },
          ]),
      { property: "og:title", content: title },
      { property: "og:description", content: description },
      { property: "og:url", content: ogUrl },
      { property: "og:site_name", content: "Junkyard Index" },
      { property: "og:locale", content: "en_US" },
      { property: "og:type", content: "website" },
      { property: "og:image", content: image },
      { property: "og:image:width", content: "1200" },
      { property: "og:image:height", content: "630" },
      { property: "og:image:alt", content: imageAlt },
      { name: "twitter:card", content: "summary_large_image" },
      { name: "twitter:title", content: title },
      { name: "twitter:description", content: description },
      { name: "twitter:image", content: image },
      { name: "twitter:image:width", content: "1200" },
      { name: "twitter:image:height", content: "630" },
      { name: "twitter:image:alt", content: imageAlt },
    ],
    scripts: parameterized ? [] : [{ type: "application/ld+json", children: structuredData }],
  };
}
