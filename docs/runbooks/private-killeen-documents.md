# Private Killeen document reads

The private Marketing Worker serves the native Killeen document over the existing API service binding. Only two transport routes are eligible.

- `GET|HEAD /_internal/killeen-document`
- `GET|HEAD /_internal/killeen-document/page/2`

The parallel Marketing release accepts the optional `JUNKYARD_KILLEEN_READ_GRANT` binding. Its JSON contains the exact HTTPS Workers origin, the lowercase SHA-256 of a randomly generated bearer token, and `issuedAt` and `expiresAt` in Unix milliseconds. A grant lasts at most 30 days. Store the raw token only in the calling server's secret configuration and rotate it before expiry. The caller sends `Authorization: Bearer <token>` and omits cookies, query parameters, and forwarded user headers. Browser rollout grants, operator reads and direct buyer routes have their existing authorization.

Successful responses carry `Cache-Control: private, no-store` and `X-Robots-Tag: noindex, nofollow`. The HTML retains the public canonical, public robots metadata and relative compiled asset URLs. The caller can serve the original HTML after validation, using its own response headers for the public route.

`X-Junkyard-Yard-Publication` is unpadded base64url-encoded JSON. Version 1 carries the requested canonical path, SHA-256 of the HTML and exact compiled Astro shell, source and yard identifiers, latest accepted census day/run/digest, source start and acceptance clocks, native directory commit, ordinary publication and yard check clocks, source and yard counts, the legacy yard summary hash, nearby digest, rendered weekly arrivals and the next temporal boundary.

Verify the body and require the shell hash to match an allowlisted set of deployed assets. Compare the ordinary source clocks, yard clock, count and summary hash against current legacy data. For scheduled VinPlus releases, derive the native run ID from the same legacy run ID as the ordinary replay, and check the decoded day and run ID. The nearby digest covers the UTF-8 JSON array of ordered `[href, name, city, state, count, Math.round(miles)]` records. Compare it against the current incumbent directory. Require a still-valid `validUntil` and reject future or inconsistent clocks. On any failure, keep the normal Next.js response.

Apply the native yard directory migrations before deploying the API and confirm that the scheduled VinPlus replay publishes its receipts into the native views. For a private release, update the API before Marketing. The API can serve the ordinary canonical path while Marketing has the transport grant disabled. During rollback, remove or disable the optional Marketing grant before rolling back the API. Existing canonical routes use the same native renderer and remain available for direct DNS cutover.
