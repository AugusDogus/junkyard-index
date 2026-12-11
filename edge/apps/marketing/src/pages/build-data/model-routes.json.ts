import { readModelCatalog } from "../../content/model-catalog.ts";

export async function GET() {
  const catalog = await readModelCatalog();

  return Response.json(catalog?.routes ?? { makes: [], retired: {} });
}
