import { describe, expect, test } from "bun:test";
import sharp from "sharp";
import { parseDonorPhotoHeaderPureTs } from "./donor-photo-validate";

describe("parseDonorPhotoHeaderPureTs", () => {
  test("parses valid JPEG and PNG dimensions accurately", async () => {
    const jpeg = await sharp({
      create: {
        width: 320,
        height: 240,
        channels: 3,
        background: { r: 20, g: 40, b: 80 },
      },
    })
      .jpeg()
      .toBuffer();

    const png = await sharp({
      create: {
        width: 128,
        height: 96,
        channels: 4,
        background: { r: 10, g: 20, b: 30, alpha: 1 },
      },
    })
      .png()
      .toBuffer();

    expect(parseDonorPhotoHeaderPureTs(jpeg)).toEqual({
      mime: "image/jpeg",
      width: 320,
      height: 240,
    });
    expect(parseDonorPhotoHeaderPureTs(png)).toEqual({
      mime: "image/png",
      width: 128,
      height: 96,
    });
  });

  test("rejects truncated, empty, and non-JPEG/PNG payloads", async () => {
    const jpeg = await sharp({
      create: {
        width: 64,
        height: 64,
        channels: 3,
        background: { r: 1, g: 2, b: 3 },
      },
    })
      .jpeg()
      .toBuffer();

    const webp = await sharp({
      create: {
        width: 64,
        height: 64,
        channels: 3,
        background: { r: 1, g: 2, b: 3 },
      },
    })
      .webp()
      .toBuffer();

    expect(parseDonorPhotoHeaderPureTs(new Uint8Array())).toBeNull();
    expect(
      parseDonorPhotoHeaderPureTs(Buffer.from("<html>not an image</html>")),
    ).toBeNull();
    expect(parseDonorPhotoHeaderPureTs(webp)).toBeNull();
    // Truncated JPEG missing EOI marker
    expect(
      parseDonorPhotoHeaderPureTs(jpeg.subarray(0, jpeg.length - 4)),
    ).toBeNull();
  });
});
