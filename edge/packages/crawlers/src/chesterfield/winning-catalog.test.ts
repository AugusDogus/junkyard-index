import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gunzipSync } from "node:zlib";
import { writeChesterfieldArchiveFixture } from "./archive-fixture.test-support.ts";
import { winningChesterfieldCatalog } from "./winning-catalog.ts";

const hash = (value: string) => createHash("sha256").update(value).digest("hex");

test("repeated winning query responses may rotate the token and must keep the same donor rows", async () => {
  const root = await mkdtemp(join(tmpdir(), "chesterfield-winning-"));

  try {
    const { manifest } = await writeChesterfieldArchiveFixture(root);
    const catalog = winningChesterfieldCatalog();

    const read = async (receipt: { sha256: string }) =>
      gunzipSync(await readFile(join(root, "native", receipt.sha256 + ".html.gz")));

    const form = hash(
      "https://chesterfieldauto.com/search-our-inventory-by-location?SelectedMake.Id=298",
    );

    catalog.document("opening/298", "GET", form, await read(manifest.opening["298"]));
    catalog.document("directory/298", "GET", form, await read(manifest.models["298"]));
    catalog.document(
      "newest",
      "GET",
      hash("https://chesterfieldauto.com/newest-cars"),
      await read(manifest.newest),
    );
    const page = await read(manifest.pages["298/5017"]);
    expect(catalog.document("page/298/5017", "POST", form, page).retain).toBe(true);

    const rotate = (s: string) =>
      Buffer.from(s.replace('value="synthetic"', 'value="changed-token"'));

    expect(catalog.document("page/298/5017", "POST", form, rotate(page.toString())).retain).toBe(
      false,
    );
    expect(() =>
      catalog.document(
        "page/298/5017",
        "POST",
        form,
        rotate(page.toString().replace("<td>blue</td>", "<td>red</td>")),
      ),
    ).toThrow("disagree");
    expect(() => catalog.document("page/298/5017", "POST", hash("wrong"), page)).toThrow(
      "selector",
    );
    catalog.document("page/298/5018", "POST", form, await read(manifest.pages["298/5018"]));

    const actual = await catalog.finish(
      manifest.catalog.asOfMs,
      703,
      manifest.catalog.appOrigin,
      async (r) => (await read(r)).toString(),
    );

    expect(actual.pages).toEqual(manifest.pages);
    expect(actual.catalog.queries).toEqual(manifest.catalog.queries);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
