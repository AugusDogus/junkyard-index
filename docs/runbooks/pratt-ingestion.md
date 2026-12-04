# Pratt's Auto Salvage ingestion

See the current [source flags and census floors](provider-coverage-go-live.md).

Pratt's Auto Salvage is one full-service donor yard at 170 Industrial Dr,
Hoxie, Arkansas 72433. Native AR18 inventory, the published address and embedded
business feature bind the catalog to the independently verified business point.
Its identity and coordinates have no overlap in the saved 267-site baseline.
The native phone is 800-348-6680. Different directory phone values remain
documented in the physical review rather than silently substituted.

The connector follows the native root, latest arrivals, make directory,
47 make controls and all 468 published model controls. The complete retained
model/arrival union contains 6,589 observations: 5,931 accepted unique donors,
603 required rejects and 55 benign duplicates. The rejects include 546 intrinsic
identity failures and 57 observations across 27 conflicting VIN groups.
All 27 rejected valid VINs remain presence evidence for reconciliation.
One donor appears only in arrivals. Native badges are diagnostic and do not
replace enumeration of the published graph.

That census missed the badged `/parts/CHRYSLER/TOWN_-and_COUNTRY/` (34) and
`/parts/LINCOLN/LINCOLN_-and_TOWN_CAR/` (16) controls: the `_-and_` route
returns an explicit "No Results Found" page. The raw `_&_` route lists every
donor (Town & Country on November 19: badge 31, 31 cards, 30 VINs), and donor
links use `_and__`. The connector keeps the published path in checkpoints,
requests the raw `_&_` spelling and checks donor links against `_and__`.
A badged model page or badged make menu that still reads as an explicit empty
fails the run before publication and names the route and badge. Pratt has no
exceptions (`PRATT_UNREACHABLE_MODEL_ROUTES` is empty): its November 13 census
lists four donors on each of the literal `/parts/GMC/SAFARI_(GMC)/` and
`/parts/CHEVROLET/BLAZER.JIMMY_(FULL_SIZE)/` routes, so dots and parentheses
prove nothing about reachability here.
A stale badge fails the same way: if a model's last donor leaves while its badge
stays positive, every run fails on that route until the badge clears. Pratt has
no closing pass, so a badge-1 model whose only donor leaves between the make
menu read and the model page read can also fail one run. Probe the route before
changing its spelling, escalate a persistent stale badge, and start a new run
after any fix, since a resumed checkpoint repeats the coverage check.

Native VIN or supported older serial, year, make/model and owned destination
are required. Native title, inquiry and literal published parent/leaf controls
must agree. Conflicting VIN/destination observations are quarantined together.
Stock, photos and dates are optional; conflicting optional values become null.
No VIN decoding, guessed aliases or image-prefix ownership inference is used.

The source minimum is 1,977 unique donors. Existing 10% rejection, 25% duplicate
and 50% previous-inventory drift limits remain. The connector stages the entire
graph and emits only after complete-source validation. Durable validation also
requires an explicit complete cursor. Initial and tampered cursors cannot
authorize reconciliation.

Each chunk permits at most eight pages and three minutes of work. Requests use
a combined 20-second request/body deadline, complete owned HTTP 200 HTML, a
2 MiB body limit and manual redirects. The shared Pratt and Lambert server
intermittently answers HTTP 5xx, drops connections (including mid-body) or
stalls, so a page that fails that way gets two more attempts, 5 then 10 seconds
apart. Redirects, 4xx, partial content, wrong MIME and other body or parse
failures are never retried, and a page that fails every attempt it gets still
fails the run. Because a chunk can defer mid-retry, one page can get two
attempts in one chunk and three more in the next. An attempt that could not end, after its backoff, within the
chunk's remaining work allowance is not sent and its backoff is skipped: a
chunk that already advanced returns its last validated checkpoint and the next
chunk retries the page. A shared serial gate preserves a 1.6-second completion gap
across chunks and attempts. Whole runs permit at most
1,024 accepted pages (retried attempts are not counted) and 128 MiB, reserving one maximum-sized document before each
request. Validated serialized cursors are capped at 8 MiB and bind the exact
qualification contract, native control prefix and retained evidence.

The independent saved replay used 518 responses and 65 serialized chunks.
All 25 fields of 5,931 vehicles match the independent native reference in
emitted batches, staged snapshots and reconciled in-memory database rows.
The proof preserves prior metadata for 27 rejected VINs, retires an absent
seed and replaces an AutoRecycler mirror while preserving its first-seen time.
The saved documents were collected at different times. This does not establish
an atomic provider snapshot or production storage capacity.

Receipts are under `.scratchpad/coverage/parent-pratt-final01/`,
`parallel-al-ms-la/pratt-implementation44/`,
`parallel-il-mo-ks/pratt-independent-review01/`,
`parallel-ut-co-ok/pratt-native-canonical25-oracle20/` and
`parallel-ak-hi/pratt-physical267-review47/`.

The source runs unless its pause flag serves false. Qualification was local only. No production
write, deployment or source enablement is authorized. On a failed request or
invalid checkpoint, preserve prior inventory and inspect the named operation.
Resume only the last validated checkpoint under the unchanged contract.
Start a new run after a policy or metadata change. Never force reconciliation
from an incomplete or rejected run.

## Parallel publication from ordinary responses

The private Pratt Workflow reads the winning ordinary response archive from
R2. It reads all make menus before the model pages, preserves raw ampersand
request paths and repeats the legacy checks for AR18, Hoxie ownership, donor
identity, conflicts, badged empty pages and the inventory floor. Each response
must match its ordered URL, byte count and SHA-256. A separate accepted Turso
read supplies the commit clock, source counters and sorted Hoxie VIN digest.
Publication requires those checks to agree before staging any inventory.

Use the accepted predecessor and its verified Hoxie count to establish the
baseline with `bun run seed:pratt-baseline <manifest> <sha256>`. The private
Workflow expects its run ID to be `pratt-<day>-<candidateRunId>`.
The staged census uses the common source transaction for inventory, search,
yard pages and the durable receipt. Retrying the same sealed census reuses
its publication. The publisher has no supplier transport or public route.

The December 2 ordinary winner accepted 5,988 Hoxie VINs from 6,650 observations
over 521 completed pages. 609 observations
were rejected and 53 were duplicates. Two independent reads agreed on all
5,988 VINs. The winning run retained zero snapshot chunks. The older archive
contains 518 original qualification responses and 5,931 independently
verified VINs. It predates the current ampersand request contract. The
historical parser check matched 148,275 field values after applying the ten
current legacy make display normalizations. The native Workflow correctly
holds that archive because it lacks the current raw ampersand controls.
The December 2 winner has zero native acceptance credit.

The publisher updates the Hoxie directory entry and verifies the search facet
counts in the same transaction as the inventory receipt. The December 3 replay
on disposable Postgres read 521 archived responses, accepted 5,988 distinct
VINs and observed 6,016. The old publisher left the search count receipt
invalid. The updated publisher stored a valid count of 5,988 for the isolated
yard, published that count in the directory and returned the same receipt on a
second publication of the run.

Pratt preserves the listing timestamp when an accepted vehicle's fields are
unchanged. Its separate observation timestamp records the ordinary commit claim.
The archive's snapshot digest covers the explicit VIN claims from rejected
records. The December 3 replay contained 28 such claims. With a populated
predecessor, an unchanged listing kept its previous timestamp and acquired
an observation at the ordinary commit claim. A completed older manifest
returned the same receipt after the upgrade. An unfinished older manifest
rejected the new plan, and a completed manifest rejected a changed prior count.
