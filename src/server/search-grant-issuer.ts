import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import type { SearchKeyGrant } from "~/lib/search-key-grant";

// Algolia signs the same unrestricted paging for Lite and Full. Bind the issuer's actual
// tier to this one render. The random salt prevents equality across independent renders.
function signature(parent: string, grant: SearchKeyGrant, salt: string) {
  const purpose = createHmac("sha256", parent)
    .update("junkyard-index:ssr-search-issuer:v1")
    .digest();
  return createHmac("sha256", purpose)
    .update(
      JSON.stringify([salt, grant.apiKey, grant.tier, grant.hiddenSources]),
    )
    .digest();
}
export function attestIssuedSearchGrant(
  parent: string,
  grant: SearchKeyGrant,
): SearchKeyGrant {
  const salt = randomBytes(16).toString("hex");
  return {
    ...grant,
    issuerProof: salt + "." + signature(parent, grant, salt).toString("hex"),
  };
}
export function signedByGrantIssuer(parent: string, grant: SearchKeyGrant) {
  const proof = /^([a-f0-9]{32})\.([a-f0-9]{64})$/.exec(
    grant.issuerProof ?? "",
  );
  return (
    !!parent &&
    !!proof?.[1] &&
    !!proof[2] &&
    timingSafeEqual(
      signature(parent, grant, proof[1]),
      Buffer.from(proof[2], "hex"),
    )
  );
}
