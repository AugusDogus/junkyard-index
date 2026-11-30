# Parallel crawler runs

The Bristol crawler reads the owner contact, the opening collection, every donor detail in collection order, and a second pass over the collection. It compares opening and closing membership before accepting vehicles. The acceptance result carries rejected records, independent VIN presence and yard metadata. A failed run preserves the last accepted inventory.

Each Cloudflare Workflow run will own its source and date. Its document reader will identify each step by run, ordinal and exact native URL. A completed step will read its immutable R2 response and verify the stored digest. A fresh network step must acquire the shared host and physical-yard permit before issuing one manual-redirect GET and report the outcome to the same authority. A lost or ambiguous dispatch must be reconciled before another send. The parser has no network capability.

The coordinator will publish accepted inventory to the parallel database in one transaction. Replaying archived documents exercises the same traversal and validation. The three-day acceptance gate counts dated, independent live runs only.

## Replay Bristol offline

Use a private directory with an ordered `manifest.json` and a `bodies/<name>.html` file for each complete unredirected HTTP 200 response. Each manifest row records its unique name, native URL, byte length and SHA-256. From the worktree root, run `bash scripts/rewrite/bristol-golden.sh "$archive" "$archive/expected.json"` to generate a new private golden master with the pinned production connector. It preserves the four emitted fields `vehicles`, `yards`, `observedVins` and `accounting`. The November 15 capture used five-document chunks with cursor serialization and validation between calls.

From `edge/packages/oracles`, run `bun run judge:bristol-crawl "$archive"`. The candidate follows the native links in order. The judge reads each corresponding response from disk, verifies its digest, and compares every emitted field with the production output. A missing response, changed closing collection or incorrect expected field fails the replay.

The November 15 archive contained 48 responses totaling 17,388,082 bytes. Both connectors accepted 41 vehicles at one yard and retained 43 observed VINs. They processed 43 donors with two rejected, zero excluded and zero duplicates. Fixed monthly cost for offline replay is $0.
