// Preserve the legacy source-wide cursor budgets. Each network reservation
// holds one maximum-sized response until its actual byte count is confirmed.
export const URGIIS_DOCUMENT_BYTES = 4 * 1024 * 1024;
export const URGIIS_SOURCE_BYTES = 8 * 1024 * 1024 * 1024;
export const URGIIS_SOURCE_REQUESTS = 30_000;

export function hasUrgiisReadBudget(requests: number, bytes: number) {
  return requests < URGIIS_SOURCE_REQUESTS && bytes <= URGIIS_SOURCE_BYTES - URGIIS_DOCUMENT_BYTES;
}
