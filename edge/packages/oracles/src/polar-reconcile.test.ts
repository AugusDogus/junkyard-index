import { expect, test } from "bun:test";
import { Effect, Redacted } from "effect";
import { type PolarContent, decodePolarReceipt, sealReceipt } from "./polar-reconcile-receipt.ts";
import { fencedBackupSha256 } from "./polar-reconcile-backup.ts";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readPolar, type PolarTransport } from "./polar-reconcile-reader.ts";

const catalog = [
  { productId: "lite-month", tier: "lite" },
  { productId: "full-year", tier: "full" },
  { productId: "lite-year", tier: "lite" },
  { productId: "legacy", tier: "full" },
  { productId: "full-month", tier: "full" },
] satisfies PolarContent["catalog"];

const token = Redacted.make("test-only");

const fixtureSub = (id: string, product_id: string, status: string, owner: string) => ({
  id,
  product_id,
  status,
  customer_id: "polar-" + owner,
  customer: { id: "polar-" + owner, external_id: owner, organization_id: "org", deleted_at: null },
});

const rows = [
  fixtureSub("s2", "lite-month", "trialing", "A"),
  fixtureSub("s1", "legacy", "active", "A"),
  fixtureSub("s3", "full-year", "past_due", "B"),
  fixtureSub("s4", "lite-year", "active", "D"),
];

const fixture: PolarTransport = async (url, init) => {
  expect(init.method).toEqual("GET");
  expect(init.redirect).toEqual("error");
  expect(url.origin).toEqual("https://sandbox-api.polar.sh");

  if (url.pathname.startsWith("/v1/products/"))
    return Response.json({ id: url.pathname.split("/").at(-1), organization_id: "org" });

  if (url.pathname === "/v1/subscriptions/" || url.pathname === "/v1/checkouts/") {
    expect(url.searchParams.getAll("product_id").sort()).toEqual(
      catalog.map((p) => p.productId).sort(),
    );
    expect(url.searchParams.get("organization_id")).toBe("org");

    if (url.pathname === "/v1/checkouts/") {
      expect(url.searchParams.getAll("status")).toEqual(["open", "confirmed"]);

      return Response.json({ items: [], pagination: { total_count: 0, max_page: 1 } });
    }

    return Response.json({ items: rows, pagination: { total_count: 4, max_page: 1 } });
  }

  const who = url.pathname.split("/").at(-2);

  if (who === "C")
    return Response.json({ error: "ResourceNotFound", detail: "customer absent" }, { status: 404 });

  if (!["A", "B", "D"].some((v) => v === who)) throw Error("Unexpected fixture operation");

  return Response.json({
    id: "polar-" + who,
    external_id: who,
    organization_id: "org",
    active_subscriptions: rows.flatMap((s) =>
      s.customer.external_id === who && ["active", "trialing"].includes(s.status)
        ? [{ id: s.id, product_id: s.product_id, status: s.status }]
        : [],
    ),
  });
};

const run = (transport: PolarTransport) =>
  Effect.runPromise(readPolar("sandbox", catalog, ["B", "D", "A", "C"], token, transport));

const at = "2026-11-30T00:00:00.000Z";

test("catalog subscription census and exact external customer state agree for every fenced auth ID", async () => {
  const result = await run(fixture);
  expect(result.accounts.map((a) => a.tier)).toEqual(["full", "free", "free", "lite"]);
  expect(result.accounts[2]?.customerId).toBeNull();
  expect(result.subscriptions.map((s) => s.id)).toEqual(["s1", "s2", "s3", "s4"]);
  const receipt = sealReceipt("fenced", at, at, result, "a".repeat(64));
  expect(await Effect.runPromise(decodePolarReceipt(JSON.stringify(receipt)))).toEqual(receipt);
  const tampered = { ...receipt, mode: "observation" };
  expect(
    await Effect.runPromise(Effect.isFailure(decodePolarReceipt(JSON.stringify(tampered)))),
  ).toBe(true);
  const inconsistent = { ...result, subscriptions: result.subscriptions.slice(1) };
  expect(
    await Effect.runPromise(
      Effect.isFailure(
        decodePolarReceipt(
          JSON.stringify(sealReceipt("fenced", at, at, inconsistent, "a".repeat(64))),
        ),
      ),
    ),
  ).toBe(true);
});

test("rejects missing and duplicate page rows, unknown subscribers and catalog leakage", async () => {
  for (const [items, total] of [
    [rows, 5],
    [[...rows, rows[0]], 5],
    [[fixtureSub("s", "full-year", "active", "E")], 1],
    [[fixtureSub("s", "foreign", "active", "A")], 1],
  ] as const) {
    const read: PolarTransport = (url, init) =>
      url.pathname === "/v1/subscriptions/"
        ? Promise.resolve(Response.json({ items, pagination: { total_count: total, max_page: 1 } }))
        : fixture(url, init);

    expect(
      await Effect.runPromise(
        Effect.isFailure(readPolar("sandbox", catalog, ["A", "B", "C", "D"], token, read)),
      ),
    ).toBe(true);
  }
});

test("fails closed on open checkouts, mismatched states, lookup errors and unknown paid products", async () => {
  for (const [suffix, response] of [
    [
      "/checkouts/",
      Response.json({ items: [{ id: "open" }], pagination: { total_count: 1, max_page: 1 } }),
    ],
    [
      "/A/state",
      Response.json({
        id: "polar-A",
        external_id: "A",
        organization_id: "org",
        active_subscriptions: [],
      }),
    ],
    [
      "/A/state",
      Response.json({
        id: "polar-A",
        external_id: "A",
        organization_id: "other",
        active_subscriptions: [],
      }),
    ],
    ["/B/state", new Response(null, { status: 404 })],
    ["/C/state", new Response(null, { status: 503 })],
    [
      "/C/state",
      Response.json({
        id: "polar-C",
        external_id: "C",
        organization_id: "org",
        active_subscriptions: [{ id: "s5", product_id: "foreign", status: "active" }],
      }),
    ],
  ] as const) {
    const read: PolarTransport = (url, init) =>
      url.pathname.endsWith(suffix) ? Promise.resolve(response) : fixture(url, init);

    expect(
      await Effect.runPromise(
        Effect.isFailure(readPolar("sandbox", catalog, ["A", "B", "C", "D"], token, read)),
      ),
    ).toBe(true);
  }
});

test("unbound terminal subscriptions preserve their ID and never acquire ownership from customer email", async () => {
  const subscription = {
    id: "legacy-id",
    product_id: "legacy",
    customer_id: "anonymous-polar",
    status: "canceled",
    customer: {
      id: "anonymous-polar",
      external_id: null,
      organization_id: "org",
      email: "same@example.invalid",
      deleted_at: null,
    },
  };

  const retired = {
    id: "anonymous-polar",
    external_id: null,
    organization_id: "org",
    active_subscriptions: [],
    email: "same@example.invalid",
  };

  const archived: PolarTransport = (url, init) => {
    if (url.pathname === "/v1/subscriptions/")
      return Promise.resolve(
        Response.json({
          items: [...rows, subscription],
          pagination: { total_count: 5, max_page: 1 },
        }),
      );

    if (url.pathname === "/v1/customers/anonymous-polar/state")
      return Promise.resolve(Response.json(retired));

    return fixture(url, init);
  };

  const result = await run(archived);
  expect(result.subscriptions[0]).toEqual({
    id: "legacy-id",
    productId: "legacy",
    customerId: "anonymous-polar",
    externalId: null,
    status: "canceled",
    active: false,
  });
  const receipt = sealReceipt("observation", at, at, result, null);
  expect(await Effect.runPromise(decodePolarReceipt(JSON.stringify(receipt)))).toEqual(receipt);

  for (const [suffix, response] of [
    ["/anonymous-polar/state", Response.json({ ...retired, external_id: "B" })],
    [
      "/anonymous-polar/state",
      Response.json({
        ...retired,
        active_subscriptions: [{ id: "foreign", product_id: "foreign", status: "active" }],
      }),
    ],
    [
      "/subscriptions/",
      Response.json({
        items: [{ ...subscription, status: "past_due" }],
        pagination: { total_count: 1, max_page: 1 },
      }),
    ],
    ["/C/state", new Response("Not Found", { status: 404 })],
  ] as const) {
    const read: PolarTransport = (url, init) =>
      url.pathname.endsWith(suffix) ? Promise.resolve(response) : archived(url, init);

    expect(
      await Effect.runPromise(
        Effect.isFailure(readPolar("sandbox", catalog, ["A", "B", "C", "D"], token, read)),
      ),
    ).toBe(true);
  }
});

test("a verified deletion and vendor ResourceNotFound preserve terminal history with no identity binding", async () => {
  const deletedAt = "2026-10-01T03:04:05.000Z";

  const sub = {
    id: "archived",
    status: "unpaid",
    product_id: "legacy",
    customer_id: "deleted",
    customer: { id: "deleted", organization_id: "org", external_id: null, deleted_at: deletedAt },
  };

  const archived: PolarTransport = (url, init) => {
    if (url.pathname === "/v1/subscriptions/")
      return Promise.resolve(
        Response.json({ items: [...rows, sub], pagination: { total_count: 5, max_page: 1 } }),
      );

    if (url.pathname === "/v1/customers/deleted/state")
      return Promise.resolve(
        Response.json({ error: "ResourceNotFound", detail: "Customer not found" }, { status: 404 }),
      );

    return fixture(url, init);
  };

  const result = await run(archived);
  expect(result.unboundCustomers).toEqual([{ customerId: "deleted", deletedAt }]);
  const changed = { ...result, unboundCustomers: [] };
  expect(
    await Effect.runPromise(
      Effect.isFailure(
        decodePolarReceipt(JSON.stringify(sealReceipt("fenced", at, at, changed, "a".repeat(64)))),
      ),
    ),
  ).toBe(true);
  expect(
    await Effect.runPromise(
      decodePolarReceipt(JSON.stringify(sealReceipt("fenced", at, at, result, "a".repeat(64)))),
    ),
  ).toEqual(sealReceipt("fenced", at, at, result, "a".repeat(64)));

  for (const read of [
    (url: URL, init: RequestInit) =>
      url.pathname.endsWith("/deleted/state")
        ? Promise.resolve(new Response(null, { status: 404 }))
        : archived(url, init),
    (url: URL, init: RequestInit) =>
      url.pathname === "/v1/subscriptions/"
        ? Promise.resolve(
            Response.json({
              items: [...rows, { ...sub, customer: { ...sub.customer, deleted_at: null } }],
              pagination: { total_count: 5, max_page: 1 },
            }),
          )
        : archived(url, init),
  ])
    expect(
      await Effect.runPromise(
        Effect.isFailure(readPolar("sandbox", catalog, ["A", "B", "C", "D"], token, read)),
      ),
    ).toBe(true);
});

test("all pages from the product-scoped census contribute to the digest", async () => {
  const many = [
    ...rows,
    ...Array.from({ length: 98 }, (_, index) =>
      fixtureSub("archived-" + index, "lite-year", "canceled", "B"),
    ),
  ];

  const pages: number[] = [];

  const paginated: PolarTransport = (url, init) => {
    if (url.pathname !== "/v1/subscriptions/") return fixture(url, init);
    const page = Number(url.searchParams.get("page"));
    pages.push(page);

    return Promise.resolve(
      Response.json({
        items: many.slice((page - 1) * 100, page * 100),
        pagination: { max_page: 2, total_count: many.length },
      }),
    );
  };

  expect((await run(paginated)).subscriptions.length).toBe(102);
  expect(pages).toEqual([1, 2]);
});

test("receipt seals only permit the immutable backup hash for fenced reads", async () => {
  const dir = mkdtempSync(join(tmpdir(), "polar-reconcile-"));

  try {
    const path = join(dir, "source.sqlite");
    writeFileSync(path, "abc");
    expect(await Effect.runPromise(fencedBackupSha256(path))).toBe(
      "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad",
    );
    writeFileSync(path + "-wal", "uncheckpointed");
    expect(await Effect.runPromise(Effect.isFailure(fencedBackupSha256(path)))).toBe(true);
    const content = await run(fixture);

    for (const [mode, sourceHash] of [
      ["fenced", null],
      ["fenced", "invalid"],
      ["observation", "a".repeat(64)],
    ] as const) {
      const text = JSON.stringify(sealReceipt(mode, at, at, content, sourceHash));
      expect(await Effect.runPromise(Effect.isFailure(decodePolarReceipt(text)))).toBe(true);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
