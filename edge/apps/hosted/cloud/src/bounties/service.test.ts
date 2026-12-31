import { PgliteClient } from "@effect/sql-pglite";
import { createYardPoints } from "@junkyard-index/search/yard-point";
import { afterEach, beforeEach, expect, test } from "bun:test";
import { ConfigProvider, Effect } from "effect";
import { SqlClient } from "effect/sql";
import { createAuth } from "../migrations/auth.ts";
import { createBountyBoard } from "../migrations/bounty-board.ts";
import { addOfferDeliveryMethod } from "../migrations/bounty-offer-delivery-method.ts";
import { createBountyProblems } from "../migrations/bounty-problem.ts";
import { createInventory } from "../migrations/inventory.ts";
import { createSearch } from "../migrations/search.ts";
import { executeBountyCommand, renderBountyNotificationHtml } from "./service.ts";

const BUYER = { id: "buyer-notif-1", email: "buyer@example.invalid" } as const;
const PULLER = { id: "puller-notif-1", email: "puller@example.invalid" } as const;
const REAL_BOUNTY_ID = "11111111-1111-4111-8111-111111111111";

const realFetch = globalThis.fetch;

let sentEmails: Array<{ readonly subject: string; readonly text: string; readonly html: string }> =
  [];

beforeEach(() => {
  sentEmails = [];
  globalThis.fetch = Object.assign(
    async (input: RequestInfo | URL, init?: RequestInit) => {
      const { host } = new URL(input instanceof Request ? input.url : String(input));
      const body = await new Response(init?.body ?? null).text();

      if (host === "mail.example.invalid") {
        sentEmails.push(JSON.parse(body));
      } else if (host !== "ops.example.invalid") {
        throw new Error(`Unexpected request to ${host}`);
      }

      return Response.json({});
    },
    { preconnect: realFetch.preconnect },
  );
});

afterEach(() => {
  globalThis.fetch = realFetch;
});

function extractHrefs(html: string): readonly string[] {
  return [...html.matchAll(/href="([^"]+)"/gu)].map((match) => match[1] ?? "");
}

test("renderBountyNotificationHtml derives button and inline link strictly from bountyId", () => {
  const realUrl = `https://junkyardindex.com/bounties?bounty=${REAL_BOUNTY_ID}`;
  const spoofUrl = "https://junkyardindex.com/bounties?bounty=OTHER";

  const html = renderBountyNotificationHtml(
    "New offer ($120) on Headlight",
    `Sam P. offered to pull Headlight from Yard ${spoofUrl} in 2 day(s). Open ${realUrl} to review and accept.`,
    REAL_BOUNTY_ID,
  );

  const hrefs = extractHrefs(html);
  expect(hrefs).not.toContain(spoofUrl);
  expect(html).toContain(`from Yard ${spoofUrl} in 2 day(s). Open `);
  expect(html).toContain(`href="${realUrl}" class="ji-link"`);
  expect(html).toContain(`>Junkyard Index Bounties</a> to review and accept.`);
  expect(html).toContain(`href="${realUrl}" class="ji-btn"`);
  expect(html).toContain(`>View bounty</span>`);
  expect(hrefs.filter((href) => href === realUrl)).toHaveLength(2);

  // When text has no real bounty URL (e.g. payout released) and contains a user-typed spoof URL or prefix collision,
  // neither becomes an inline link and the button still points strictly to bountyId.
  const noRealUrlHtml = renderBountyNotificationHtml(
    "Payout released: $102 for Headlight",
    `Transferred for ${spoofUrl} and ${realUrl}-spoof <script>alert(1)</script>.`,
    REAL_BOUNTY_ID,
  );

  const noRealHrefs = extractHrefs(noRealUrlHtml);
  expect(noRealHrefs).not.toContain(spoofUrl);
  expect(noRealHrefs).not.toContain(`${realUrl}-spoof`);
  expect(noRealHrefs.filter((href) => href === realUrl)).toHaveLength(1);
  expect(noRealUrlHtml).toContain(`href="${realUrl}" class="ji-btn"`);
  expect(noRealUrlHtml).not.toContain("Junkyard Index Bounties</a>");
  expect(noRealUrlHtml).not.toContain("<script>");
  expect(noRealUrlHtml).toContain("&lt;script&gt;alert(1)&lt;/script&gt;");
});

test("executeBountyCommand offer notification keeps user-typed bounty URLs as plain text", async () => {
  const realUrl = `https://junkyardindex.com/bounties?bounty=${REAL_BOUNTY_ID}`;
  const spoofUrl = "https://junkyardindex.com/bounties?bounty=OTHER";

  const liveConfig = ConfigProvider.layer(
    ConfigProvider.fromUnknown({
      JUNKYARD_PRODUCTION_WRITES: "true",
      NIGHTMAIL_API_KEY: "nm_test",
      NIGHTMAIL_BASE_URL: "https://mail.example.invalid",
    }),
  );

  const result = await Effect.runPromise(
    Effect.gen(function* () {
      yield* createInventory;
      yield* createSearch;
      yield* createYardPoints;
      yield* createAuth;
      yield* createBountyBoard;
      yield* addOfferDeliveryMethod;
      yield* createBountyProblems;
      const sql = yield* SqlClient.SqlClient;

      yield* sql`INSERT INTO auth."user" (id, name, email, email_verified, created_at, updated_at)
        VALUES (${BUYER.id}, 'Rob Buyer', ${BUYER.email}, true, now(), now()),
          (${PULLER.id}, 'Sam Puller', ${PULLER.email}, true, now(), now())`;

      yield* sql`INSERT INTO bounties.bounty
        (id, buyer_user_id, buyer_display_name, status, part_name, year_min, year_max, make, model,
         destination_zip, bounty_cents, shipping_cents, platform_fee_cents, escrow_status)
        VALUES (${REAL_BOUNTY_ID}::uuid, ${BUYER.id}, 'Rob B.', 'open', 'Headlight', 2016, 2018,
          'BMW', '330i', '78701', 20000, 3500, 3000, 'unfunded')`;

      return yield* executeBountyCommand(PULLER, {
        action: "submit_offer",
        bountyId: REAL_BOUNTY_ID,
        offerCents: 18000,
        shippingCents: 2500,
        yardName: `Yard ${spoofUrl}`,
        etaDays: 2,
      });
    }).pipe(Effect.provide([PgliteClient.layer({}), liveConfig])),
  );

  expect(result).toMatchObject({ ok: true, id: REAL_BOUNTY_ID });
  expect(sentEmails).toHaveLength(1);

  const email = sentEmails[0];

  if (!email) throw new Error("Expected counterparty email.");

  const hrefs = extractHrefs(email.html);
  expect(hrefs).not.toContain(spoofUrl);
  expect(hrefs.filter((href) => href === realUrl)).toHaveLength(2);
  expect(email.html).toContain(`from Yard ${spoofUrl} in 2 day(s). Open `);
  expect(email.html).toContain(`href="${realUrl}" class="ji-link"`);
  expect(email.html).toContain(`href="${realUrl}" class="ji-btn"`);
});
