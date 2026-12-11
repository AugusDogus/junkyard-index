import { readMakeCatalog } from "../../content/make-catalog.ts";

export async function GET() {
  const catalog = await readMakeCatalog();

  return Response.json(catalog?.routes ?? { live: [], retired: {} });
}
