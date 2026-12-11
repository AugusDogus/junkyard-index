import { WorkerEntrypoint } from "cloudflare:workers";

export default class InventoryApi extends WorkerEntrypoint {
  fetch(request) {
    return this.readInventory(request);
  }

  readInventory(request) {
    const { pathname } = new URL(request.url);

    if (pathname === "/api/dashboard/search-browse")
      return Response.json({ regions: [], makes: [] });

    if (pathname === "/internal/dashboard-search")
      return Response.json({ nbHits: 0, hits: [], extraFullServiceCount: 0 });

    return new Response(null, { status: 404 });
  }
}
