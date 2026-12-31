import { socialCardUrl } from "@junkyard-index/marketing/social-card";
import { AuthPage } from "../../contracts/auth-page.ts";

export function authHead(page: AuthPage) {
  const title = AuthPage.pages[page].title + " | Junkyard Index";

  const description =
    "Search salvage yard inventory across major yard networks, save searches, and get alerts when new vehicles arrive.";

  const canonical = AuthPage.site + "/auth/" + page;
  const image = socialCardUrl;
  const alt = "Junkyard Index: search salvage yard inventory across yard networks";

  return {
    links: [{ rel: "canonical", href: canonical }],
    meta: [
      { title },
      { name: "description", content: description },
      { name: "author", content: "Junkyard Index" },
      {
        name: "keywords",
        content:
          "junkyard,salvage yard,auto parts,used car parts,pick your part,LKQ,Pick-n-Pull,self-service auto parts,car parts search,junkyard inventory",
      },
      { name: "creator", content: "Junkyard Index" },
      { name: "robots", content: "noindex, follow" },
      { name: "referrer", content: "no-referrer" },
      { property: "og:title", content: title },
      { property: "og:description", content: description },
      { property: "og:url", content: canonical },
      { property: "og:site_name", content: "Junkyard Index" },
      { property: "og:locale", content: "en_US" },
      { property: "og:type", content: "website" },
      { property: "og:image", content: image },
      { property: "og:image:width", content: "1200" },
      { property: "og:image:height", content: "630" },
      { property: "og:image:alt", content: alt },
      { name: "twitter:card", content: "summary_large_image" },
      { name: "twitter:title", content: title },
      { name: "twitter:description", content: description },
      { name: "twitter:image", content: image },
      { name: "twitter:image:width", content: "1200" },
      { name: "twitter:image:height", content: "630" },
      { name: "twitter:image:alt", content: alt },
    ],
  };
}
