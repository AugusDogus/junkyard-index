/** A census captured outside production for one yard, stored as a private
 * checkpoint-state Blob by `scripts/store-urgiis-census-seed.ts`. */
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
  new Map();
