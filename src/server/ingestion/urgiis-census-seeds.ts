/** Prefix for URG IIS captured census seeds stored in R2 `HandoffSnapshots`. */
export const URGIIS_CENSUS_SEED_PREFIX = "urgiis-census-seeds/v1/";

/** A census captured outside production for one yard, stored as a gzipped
 * checkpoint-state object in R2 `HandoffSnapshots`. */
export interface UrgiisCensusSeed {
  readonly path: string;
  /** The capture's terminal cursor `stateHash`. */
  readonly stateHash: string;
}

/**
 * Captured censuses by tenant code. A run uses one only while the accepted
 * census has no usable entry for that tenant or an older one, and only as crawl
 * evidence: it passes the same qualification, checksum and age checks, and the
 * tenant still publishes through its own closing and admission checks. Remove
 * an entry once the yard has published.
 */
export const URGIIS_CENSUS_SEEDS: ReadonlyMap<string, UrgiisCensusSeed> =
  new Map([
    // Captured December 26, 2026 through the residential HTTP proxy.
    [
      "fitz",
      {
        path: "urgiis-census-seeds/v1/fitz/state.json-mjCGgAPMxIhT03RDzid3IjiPKXc7xp.gz",
        stateHash: "680645db",
      },
    ],
    // Captured December 24, 2026 through the Boat reader.
    [
      "united",
      {
        path: "urgiis-census-seeds/v1/united/state.json-FZrOoVGOAO9iv7EFf2lWZAQYtEpUcq.gz",
        stateHash: "42f6c297",
      },
    ],
    [
      "ace-iowa",
      {
        path: "urgiis-census-seeds/v1/ace-iowa/state.json-OMpcXXTeW42MlOiOR32JXNJrPayEFG.gz",
        stateHash: "fca21775",
      },
    ],
    [
      "lentini",
      {
        path: "urgiis-census-seeds/v1/lentini/state.json-9TvX7pHkEPDuCw6zfb0mlT5GuE5zr4.gz",
        stateHash: "9706cb80",
      },
    ],
    [
      "dings",
      {
        path: "urgiis-census-seeds/v1/dings/state.json-uhIUUrSOX2j1ajmALuYldXsb21su1H.gz",
        stateHash: "d5c896c0",
      },
    ],
    [
      "premier",
      {
        path: "urgiis-census-seeds/v1/premier/state.json-vYvTwxhh6HSQXy8mO29t5yl3hptsB2.gz",
        stateHash: "51973403",
      },
    ],
    [
      "junior-sinn",
      {
        path: "urgiis-census-seeds/v1/junior-sinn/state.json-uB6z3VkQUSbLo4UUF5wOOLBIvWDNtJ.gz",
        stateHash: "0993ea7f",
      },
    ],
    [
      "az",
      {
        path: "urgiis-census-seeds/v1/az/state.json-JrlDwOkxMRkxruwdbnaJ80eQhjWXcl.gz",
        stateHash: "6fe1037e",
      },
    ],
  ]);
