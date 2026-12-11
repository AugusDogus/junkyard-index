# Preserve donor photos for the parallel site

Public inventory links address JPEG and PNG photos by their SHA-256 digest at
`/api/inventory-photos/<sha256>`. The Marketing Worker reads the same key from
the retained, private Alchemy `DonorPhotos` bucket. During the parallel run,
the private Worker requires the operator bearer and returns private, uncached
responses. At the production origin, verified images have an immutable one-year
cache lifetime. Missing keys return 404. A storage failure or a mismatch in
length, digest, or media type returns 503 with a 60-second retry interval.

## Refresh the archive

1. From the project root, run `bun scripts/rewrite/export-preserved-photos.ts <directory>`
   with the existing project's Blob credential supplied as `BLOB_READ_WRITE_TOKEN`.
   Use an operator-only directory outside the checkout. The export decodes every
   image and checks a second full listing before publishing its manifest.
2. From `edge/apps/hosted/cloud`, run `bun run publish:donor-photos` with
   `DONOR_PHOTO_DIRECTORY` set to the absolute export path, `DONOR_PHOTO_BUCKET`
   set to the physical bucket from the named Alchemy stage, and the project's
   Cloudflare deployment credentials loaded. The temporary R2 session is scoped
   to `donor-photos/`. Each write requires a missing key. The publisher reads back
   every object, including existing keys, and checks its type, size and digest.
3. Reconcile the full R2 listing against the source manifest and read the route
   through the private Marketing deployment. Repeat the export when vehicles gain
   preserved images and before comparing pages from a newer inventory snapshot.

To rehearse the route locally, run `bun run check` in the prepared `edge`
workspace. From `edge/packages/oracles`, run
`bun run judge:donor-photos <compiled-cloud-directory> <jpeg-file> <png-file>`.
The judge uses workerd, an isolated R2 bucket and denied outbound requests.
It exercises the byte, range, cache, access and corrupt-object behavior.

The December 2 snapshot contained 4,763 JPEGs and three PNGs, totaling
613,396,960 bytes. R2 Standard storage for that snapshot is about $0.0092 per
month before allowances, plus metered operations. The bucket adds $0 in fixed
monthly charges. The shared yard CDN relay uses a separate route.
