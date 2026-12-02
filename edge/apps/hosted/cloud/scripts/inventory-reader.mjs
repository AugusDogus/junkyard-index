import assert from "node:assert/strict";

export default {
  async test(_controller, { Api }) {
    const request = (path, method = "GET", headers) =>
      new Request("https://fixture.invalid" + path, { method, headers });

    const read = (path, method) => Api.readInventory(request(path, method));
    const oracle = { authorization: "Bearer " + "0".repeat(64) };

    const browse = await read("/api/dashboard/search-browse");
    assert.equal(browse.status, 200);
    assert.deepEqual(await browse.json(), {
      regions: [{ name: "Ohio", href: "/junkyards/ohio" }],
      makes: [{ name: "Ford", href: "/cars/ford" }],
    });

    const results = await read("/internal/dashboard-search?q=ford");
    assert.equal(results.status, 200);
    const page = await results.json();
    assert.equal(page.nbHits, 0);
    assert.equal(page.extraFullServiceCount, 0);
    assert.deepEqual(page.hits, []);

    const sitemap = await read("/cars/sitemap.xml");
    assert.equal(sitemap.status, 200);
    assert.match(await sitemap.text(), /<loc>https:\/\/junkyardindex\.com\/cars\/ford<\/loc>/u);
    const directory = await read("/junkyards/sitemap.xml", "HEAD");
    assert.equal(directory.status, 200);
    assert.equal(await directory.text(), "");
    // The fixture has no yard publication. An admitted read reaches the missing data.
    assert.equal((await read("/junkyards/ohio/north")).status, 503);
    const redirect = await read("/inventory/yard-42", "HEAD");
    assert.equal(redirect.status, 308);
    assert.equal(redirect.headers.get("location"), "/junkyards/ohio/north");
    assert.equal(await redirect.text(), "");

    for (const [path, method] of [
      ["/internal/ready", "GET"],
      ["/internal/search", "POST"],
      ["/internal/buyer-search", "POST"],
      ["/internal/alert-match", "POST"],
      ["/internal/dashboard-search", "POST"],
      ["/api/dashboard/search-browse", "HEAD"],
      ["/cars/sitemap.xml", "DELETE"],
      ["/inventory/yard-42", "PUT"],
      ["/junkyards/ohio/north", "POST"],
      ["/unknown", "GET"],
    ]) {
      assert.equal((await read(path, method)).status, 404, method + " " + path);
      const withOracle = await Api.readInventory(request(path, method, oracle));
      assert.equal(withOracle.status, 404, method + " " + path + " with oracle key");
    }

    for (const path of [
      "/internal/dashboard-search",
      "/api/dashboard/search-browse",
      "/internal/ready",
    ]) {
      assert.equal((await Api.fetch(request(path))).status, 401, path);
    }

    const direct = await Api.fetch(request("/internal/dashboard-search?q=ford", "GET", oracle));
    assert.equal(direct.status, 200);
    assert.deepEqual(await direct.json(), page);
    assert.equal((await Api.fetch(request("/internal/ready", "GET", oracle))).status, 204);
  },
};
