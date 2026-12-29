# Preserved donor photos

Public inventory links address JPEG and PNG photos by their SHA-256 digest at
`/api/inventory-photos/<sha256>`. The Marketing Worker reads the same key from
the retained, private Alchemy `DonorPhotos` bucket. Verified images have an immutable one-year
cache lifetime. Missing keys return 404. A storage failure or a mismatch in
length, digest, or media type returns 503 with a 60-second retry interval.

The crawler stores new photos in that bucket. To add photos from a folder, run
`bun run publish:donor-photos` in `edge/apps/hosted/cloud` with
`DONOR_PHOTO_DIRECTORY` set to its absolute path, `DONOR_PHOTO_BUCKET` set to the
bucket name, and Cloudflare deployment credentials loaded. It never overwrites a
photo, and it reads back every object to check its type, size and digest.

The December 2 snapshot contained 4,763 JPEGs and three PNGs, totaling
613,396,960 bytes. R2 Standard storage for that snapshot is about $0.0092 per
month before allowances, plus metered operations. The bucket adds $0 in fixed
monthly charges. The shared yard CDN relay uses a separate route.
