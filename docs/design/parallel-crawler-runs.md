# Parallel crawler runs

The Bristol crawler reads the owner contact, the opening collection, every donor detail in collection order, and a second pass over the collection. It compares opening and closing membership before accepting vehicles. The acceptance result carries rejected records, independent VIN presence and yard metadata. A failed run preserves the last accepted inventory.

Each Cloudflare Workflow run will own its source and date. Its document reader will identify each step by run, ordinal and exact native URL. A completed step will read its immutable R2 response and verify the stored digest. A fresh network step must acquire the shared host and physical-yard permit before issuing one manual-redirect GET and report the outcome to the same authority. A lost or ambiguous dispatch must be reconciled before another send. The parser has no network capability.

The coordinator will publish accepted inventory to the parallel database in one transaction. Replaying archived documents exercises the same traversal and validation. The three-day acceptance gate counts dated, independent live runs only.
