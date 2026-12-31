import { socialCardUrl } from "@junkyard-index/marketing/social-card";

const title = "Search Junkyard Inventory by Make, Model & VIN | Junkyard Index";

const description =
  "Search live salvage yard inventory across LKQ Pick Your Part, Pick-n-Pull, Pull-A-Part, and regional yards. Filter by year, make, model, VIN, distance, and arrival date.";

const canonical = "https://junkyardindex.com/search";
const image = socialCardUrl;
const imageAlt = "Junkyard Index: search salvage yard inventory across yard networks";

export function searchHead(parameterized: boolean) {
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
          "junkyard,salvage yard,auto parts,used car parts,pick your part,LKQ,Pick-n-Pull,self-service auto parts,car parts search,junkyard inventory",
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
      { property: "og:url", content: canonical },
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
  };
}
