import { expect, test } from "bun:test";
import { YardPhotoRelay } from "./photo-relay.ts";

const cdn = "https://da8h1v3w8q6n5.cloudfront.net";
const site = "https://junkyardindex.com";
const relay = "/api/yard-photos";

test("yard and search thumbnails round trip through the shared CDN relay", () => {
  for (const path of [
    "/ca22/images/26919/26919_0.jpg",
    "/kk25/images/26J178/26J178_1.jpg",
    "/ks12/images/-315/-315_2121.jpg",
  ]) {
    const src = cdn + path;
    const result = YardPhotoRelay.wsrvSource(src, site);

    expect(result).toBe(site + relay + path);
    expect(YardPhotoRelay.upstreamUrl(new URL(result ?? site).pathname)?.href).toBe(src);
  }
});

test("decodes a catch-all pathname once and rejects malformed or unsupported paths", () => {
  expect(YardPhotoRelay.upstreamUrl(relay + "/ca22%2fimages/26919/26919%5f0.jpeg")?.href).toBe(
    cdn + "/ca22/images/26919/26919_0.jpeg",
  );

  for (const path of [
    "/ca22/images/a/a.jpg",
    relay,
    relay + "/CA22/images/26919/x.jpg",
    relay + "/ca22/images/%2e%2e/x.jpg",
    relay + "/ca22/images/26919/x.jpg%3fq",
    relay + "/ca22/images/26919/x%252ejpg",
    relay + "/ca22/images/26919/%xx.jpg",
    relay + "/ca22/images/26919/x.svg",
    relay + "//outside.example/ca22/images/a/a.jpg",
  ])
    expect(YardPhotoRelay.upstreamUrl(path)).toBeNull();
});

test("skips wsrv for photo CDNs that block wsrv or already serve right-sized thumbnails", () => {
  expect(
    YardPhotoRelay.wsrvSource(
      "https://cdn.row52.com/images/e6349138-ba05-49c5-a699-2f2dd899375f.JPG",
      site,
    ),
  ).toBeNull();
  expect(
    YardPhotoRelay.wsrvSource(
      "https://cdn.pypapps.com/carbuy/CAR-FRONT-LEFT_27096093_front_left_corner.jpg?w=500&h=500",
      site,
    ),
  ).toBeNull();
  expect(
    YardPhotoRelay.wsrvSource("https://cdn.pypapps.com/carbuy/CAR-FRONT-LEFT_26965068.jpg", site),
  ).toBe("https://cdn.pypapps.com/carbuy/CAR-FRONT-LEFT_26965068.jpg");
  expect(
    YardPhotoRelay.wsrvSource(
      "https://pix.vanderhaags.com/640/truck-fld120sd-freightliner-84b621cb7b.JPG",
      site,
    ),
  ).toBeNull();
  expect(
    YardPhotoRelay.wsrvSource(
      "https://static.u-pullandsave.com/medium/e4af84da-bc26-4805-a2c6-11149a321d16.jpg",
      site,
    ),
  ).toBeNull();
  expect(
    YardPhotoRelay.wsrvSource(
      "https://www.nordstromsauto.com/carphotos/202L/KD1972-202L.jpg",
      site,
    ),
  ).toBeNull();
  expect(
    YardPhotoRelay.wsrvSource(
      "https://www.lomoca.com/wp-content/uploads/2026/12/461c6325-48c7-4c19-9cd1-58560933ef18-2012-Kenworth-T800_f-640x480.webp",
      site,
    ),
  ).toBeNull();
});
