import { expect, test } from "bun:test";
import { YardPhotoRelay } from "./yard-photo-relay";

const APP = "https://junkyardindex.com";
const CDN = "https://da8h1v3w8q6n5.cloudfront.net";

test("wsrv reads the shared yard CDN's photos through the relay", () => {
  expect(
    YardPhotoRelay.wsrvSource(`${CDN}/kk25/images/26J178/26J178_1.jpg`, APP),
  ).toBe(`${APP}/api/yard-photos/kk25/images/26J178/26J178_1.jpg`);
  expect(
    YardPhotoRelay.wsrvSource(`${CDN}/ks12/images/-315/-315_2121.jpg`, APP),
  ).toBe(`${APP}/api/yard-photos/ks12/images/-315/-315_2121.jpg`);
});

test("other hosts go to wsrv unchanged", () => {
  for (const src of [
    "https://photos.example.com/kk25/images/1/1_0.jpg",
    "https://da8h1v3w8q6n5.cloudfront.net.example.com/kk25/images/1/1_0.jpg",
    "not a URL",
  ])
    expect(YardPhotoRelay.wsrvSource(src, APP)).toBe(src);
});

test("a CDN photo outside the relay's paths has no wsrv source", () => {
  for (const src of [
    `${CDN}/kk25/photo.jpg?size=large`,
    `${CDN}/kk25/images/1/1_0.jpg?x=1`,
    `${CDN}/kk25/images/1/1_0.png`,
    `${CDN}/kk25/other/1/1_0.jpg`,
  ])
    expect(YardPhotoRelay.wsrvSource(src, APP)).toBeNull();
});

test("the relay names only photo paths on the CDN", () => {
  expect(
    YardPhotoRelay.upstreamUrl(["ca22", "images", "26919", "26919_0.jpg"])
      ?.href,
  ).toBe(`${CDN}/ca22/images/26919/26919_0.jpg`);
  for (const segments of [
    ["ca22", "images", "26919"],
    ["ca22", "images", "..", "26919_0.jpg"],
    ["ca22", "images", "26919", "26919_0.jpg", "x.jpg"],
    ["ca22", "images", "a b", "26919_0.jpg"],
    ["CA22", "images", "26919", "26919_0.jpg"],
  ])
    expect(YardPhotoRelay.upstreamUrl(segments)).toBeNull();
});
