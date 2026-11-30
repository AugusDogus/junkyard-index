import { expect, test } from "bun:test";
import sharp from "sharp";
import { rootMetadata } from "./root-metadata";

// The explicit icons list hides Next's icon file conventions, so every raster
// icon has to be listed here as well as exist next to this file.
const iconFile = (name: string) => new URL(name, import.meta.url).pathname;

test("the root metadata lists the SVG favicon, a PNG favicon and an Apple touch icon", () => {
  expect(rootMetadata.icons).toEqual({
    icon: [
      { url: "/favicon.svg", type: "image/svg+xml" },
      { url: "/icon.png", type: "image/png", sizes: "48x48" },
    ],
    apple: [{ url: "/apple-icon.png", type: "image/png", sizes: "180x180" }],
  });
});

// iOS fills transparent Home Screen icon pixels with black.
test("the Apple touch icon is an opaque 180x180 PNG", async () => {
  const meta = await sharp(iconFile("apple-icon.png")).metadata();
  expect(meta).toMatchObject({ format: "png", width: 180, height: 180 });
  expect(meta.hasAlpha).toBe(false);
});

test("the PNG favicon is 48x48 for browsers without SVG favicons", async () => {
  const meta = await sharp(iconFile("icon.png")).metadata();
  expect(meta).toMatchObject({ format: "png", width: 48, height: 48 });
});
