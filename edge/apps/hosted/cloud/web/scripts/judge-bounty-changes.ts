import { equal, match, ok } from "node:assert/strict";
import {
  BountyCommand,
  type BountyBoardState,
  type BountyOfferSummary,
  type BountySummary,
} from "@junkyard-index/hosted-cloud-web/bounties";
import dashboard from "@junkyard-index/hosted-cloud-web/server";
import { Schema } from "effect";
import { chromium, type Page } from "playwright-core";

// What a buyer sees when their request or an offer changes under an open form. The server's side of it is
// tested next to the server; here it answers what each case needs.
const origin = "http://dashboard-fixture.test";
const assets = new URL("../dist/client/", import.meta.url);
const ID = "11111111-1111-4111-8111-111111111111";

const OFFER: BountyOfferSummary = {
  id: "22222222-2222-4222-8222-222222222222",
  pullerDisplayName: "Sam P.",
  isMine: false,
  offerCents: 12_000,
  shippingCents: 3500,
  yardName: "Test Yard",
  etaDays: 2,
  message: null,
  deliveryMethod: "ship",
  status: "pending",
  createdAt: "2026-12-21T00:00:00.000Z",
};

const REQUEST: BountySummary = {
  id: ID,
  status: "open",
  escrowStatus: "unfunded",
  isBuyer: true,
  isClaimedPuller: false,
  buyerDisplayName: "Rob B.",
  partName: "Headlight",
  partNumber: null,
  yearMin: 2016,
  yearMax: 2018,
  make: "BMW",
  model: "330i",
  trim: null,
  color: null,
  referenceVin: null,
  preferredYard: null,
  notes: null,
  destinationZip: "78701",
  destinationCity: "Austin",
  destinationState: "TX",
  distanceMiles: null,
  deliveryPreference: "ship_to_me",
  bountyCents: 12_000,
  shippingCents: 3500,
  platformFeeBps: 1500,
  platformFeeCents: 1800,
  pullerPayoutCents: 13_700,
  claimedByName: null,
  proofPhotoUrl: null,
  proofNotes: null,
  shippingCarrier: null,
  trackingNumber: null,
  createdAt: "2026-12-21T00:00:00.000Z",
  claimedAt: null,
  pulledAt: null,
  shippedAt: null,
  completedAt: null,
  matchingDonorCount: 0,
  matchingDonors: [],
  offers: [],
};

const boardOf = (request: BountySummary): BountyBoardState => ({
  viewer: { kind: "account", displayName: "Rob B.", pullerProfile: null },
  stripeConnectLive: true,
  counts: { open: 1, inProgress: 0, completed: 0, totalVehiclesIndexed: 1 },
  bounties: [request],
});

type Answer = "saved" | "lost" | { readonly refused: string };

interface Case {
  readonly name: string;
  readonly before?: Partial<BountySummary>;
  /** What the request says once the first command arrived. */
  readonly after?: Partial<BountySummary>;
  readonly answers?: readonly Answer[];
  readonly run: (page: Page, sent: readonly BountyCommand[]) => Promise<void>;
}

const dialog = (page: Page) => page.getByRole("dialog");
const price = (page: Page) => dialog(page).getByLabel("Offer for part and pull ($)");
const shipping = (page: Page) => dialog(page).getByLabel("Shipping ($)");
const save = (page: Page) => dialog(page).getByRole("button", { name: "Save changes" }).click();
const focused = (page: Page) => page.evaluate(() => document.activeElement?.textContent ?? "");

const openChange = (page: Page) =>
  page.getByRole("button", { name: "Change price or delivery" }).click();

async function choose(page: Page, delivery: string) {
  await dialog(page).getByLabel("Delivery").click();
  await page.getByRole("option", { name: delivery, exact: true }).click();
}

async function gone(page: Page) {
  await dialog(page).waitFor({ state: "detached" });
}

const cases: readonly Case[] = [
  {
    name: "a request that closed meanwhile says so on its card, which takes the focus",
    after: { status: "cancelled" },
    answers: [{ refused: "This bounty is not open any more, so it cannot be changed." }],
    run: async (page) => {
      await openChange(page);
      await price(page).fill("250");
      await save(page);
      await gone(page);
      await page.getByRole("status").getByText("not open any more").waitFor();
      await page.waitForFunction(() => document.activeElement?.tagName === "ARTICLE");
    },
  },
  {
    name: "an old tab is shown the current terms, and keeps only what was typed in it",
    after: { bountyCents: 25_000 },
    answers: [{ refused: "This request was changed somewhere else meanwhile." }, "saved"],
    run: async (page, sent) => {
      await openChange(page);
      await choose(page, "Shipping or local pickup");
      await save(page);
      await dialog(page).getByText("Pull bounty: $250 (was $120)").waitFor();
      match(await focused(page), /^What changed/u);
      equal(await price(page).inputValue(), "250");
      match(await dialog(page).getByLabel("Delivery").innerText(), /Shipping or local pickup/u);
      await save(page);
      await gone(page);
      const [first, second] = sent;
      ok(first?.action === "change_terms" && second?.action === "change_terms");
      equal(first.seenTerms.bountyCents, 12_000);
      equal(second.seenTerms.bountyCents, 25_000);
      equal(second.bountyCents, 25_000);
      equal(second.deliveryPreference, "either");
    },
  },
  {
    name: "a change that was saved while its answer got lost is reported as saved",
    after: { bountyCents: 25_000 },
    answers: ["lost"],
    run: async (page) => {
      await openChange(page);
      await price(page).fill("250");
      await save(page);
      await gone(page);
      await page.getByText("Saved. Pullers now see your new terms.").waitFor();
    },
  },
  {
    name: "an offer that came first is explained, and the way back leads to it",
    after: { offers: [OFFER] },
    answers: [{ refused: "Nothing was changed." }],
    run: async (page) => {
      await openChange(page);
      await price(page).fill("250");
      await save(page);
      await dialog(page).getByText("You just got an offer").waitFor();
      await dialog(page).getByRole("button", { name: "See the offer" }).click();
      await gone(page);
      await page.waitForFunction(() => document.activeElement?.classList.contains("offer-list"));
      equal(await page.getByText("Nothing was changed.").count(), 0);
    },
  },
  {
    name: "choosing pickup and changing one's mind keeps the shipping amount",
    run: async (page) => {
      await openChange(page);
      await choose(page, "Local pickup");
      equal(await shipping(page).inputValue(), "0");
      await choose(page, "Ship to me");
      equal(await shipping(page).inputValue(), "35");
      await dialog(page).getByRole("button", { name: "Keep it as it is" }).click();
      await gone(page);

      await page.getByRole("button", { name: "Post bounty" }).first().click();
      await shipping(page).fill("45");
      await choose(page, "Local pickup");
      equal(await shipping(page).inputValue(), "0");
      await choose(page, "Shipping or local pickup");
      equal(await shipping(page).inputValue(), "45");
    },
  },
  {
    name: "an edited offer is accepted only once the buyer has seen it",
    before: { offers: [OFFER] },
    after: { offers: [{ ...OFFER, offerCents: 40_000 }] },
    answers: [{ refused: "The puller just changed this offer." }, "saved"],
    run: async (page, sent) => {
      const accept = page.getByRole("button", { name: /^Accept offer/u });
      await accept.click();
      await page.getByText("Part and pull: $400 (was $120)").waitFor();
      match(await focused(page), /^What changed/u);
      await accept.click();
      await page.getByText("Accepted Sam P.'s offer").waitFor();
      const [first, second] = sent;
      ok(first?.action === "accept_offer" && second?.action === "accept_offer");
      equal(first.seenOffer?.offerCents, 12_000);
      equal(second.seenOffer?.offerCents, 40_000);
    },
  },
];

const browser = await chromium.launch();

async function judge({ name, before, after, answers = [], run }: Case, width: number) {
  const page = await browser.newPage({
    viewport: { width, height: 844 },
    serviceWorkers: "block",
  });

  page.setDefaultTimeout(8000);
  const sent: BountyCommand[] = [];
  const errors: string[] = [];
  page.on("pageerror", (error) => errors.push(error.message));

  const board = () => boardOf({ ...REQUEST, ...before, ...(sent.length > 0 ? after : undefined) });

  await page.route("**/*", async (route) => {
    const request = route.request();
    const url = new URL(request.url());

    if (url.origin !== origin) return route.abort();

    if (url.pathname === "/api/bounties" && request.method() === "POST") {
      sent.push(Schema.decodeUnknownSync(BountyCommand)(request.postDataJSON()));
      const answer = answers[sent.length - 1] ?? "saved";

      if (answer === "lost") return route.abort();

      return answer === "saved"
        ? route.fulfill({ json: { id: ID, status: "open", refund: "none" } })
        : route.fulfill({ status: 409, json: { error: answer.refused } });
    }

    if (url.pathname === "/api/bounties") return route.fulfill({ json: board() });

    if (url.pathname === "/api/bounties/shipping-yards")
      return route.fulfill({ json: { yards: [] } });

    if (url.pathname.startsWith("/api/")) return route.fulfill({ json: null });

    const asset = Bun.file(new URL("." + url.pathname, assets));

    if (url.pathname.startsWith("/assets/") && (await asset.exists()))
      return route.fulfill({
        contentType: asset.type,
        body: Buffer.from(await asset.arrayBuffer()),
      });

    if (request.resourceType() !== "document") return route.fulfill({ status: 204 });

    const response = await dashboard.fetch(new Request(url), {
      context: { apiFetch: async () => Response.json(board()) },
    });

    return route.fulfill({
      status: response.status,
      contentType: "text/html",
      body: await response.text(),
    });
  });

  try {
    await page.goto(`${origin}/bounties?bounty=${ID}`, { waitUntil: "networkidle" });
    await run(page, sent);
    equal(errors.join("\n"), "");
    console.log(`ok ${width} ${name}`);
  } catch (error) {
    throw new Error(`${width} px: ${name}`, { cause: error });
  } finally {
    await page.close();
  }
}

try {
  await Promise.all([390, 1280].flatMap((width) => cases.map((item) => judge(item, width))));
} finally {
  await browser.close();
}
