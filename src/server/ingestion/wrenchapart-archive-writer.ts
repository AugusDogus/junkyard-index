import { gzipSync } from "node:zlib";
import { crawlTraffic } from "./crawl-traffic";
import { retainPrivateCrawlBlob } from "./private-crawl-blob";
import {
  wrenchApartDigest,
  type WrenchApartAcceptedArchive,
  type WrenchApartChunkArchive,
} from "./wrenchapart-observed";

const prefix = "wrenchapart-observations";

export async function retainWrenchApartChunk(
  archive: WrenchApartChunkArchive,
  token: string,
) {
  const { directory, catalog, ...metadata } = archive;
  const blob = gzipSync(
    JSON.stringify({
      ...metadata,
      directory: {
        ...directory.receipt,
        bodyBase64: directory.body.toString("base64"),
      },
      catalog: {
        ...catalog.receipt,
        bodyBase64: catalog.body.toString("base64"),
      },
    }),
  );
  const hash = wrenchApartDigest(blob);
  const pathname = `${prefix}/${archive.day}/${archive.runId}/chunks/${archive.locationId}-${hash}.json.gz`;
  await crawlTraffic.exit(() =>
    retainPrivateCrawlBlob(
      pathname,
      blob,
      token,
      "application/octet-stream",
      "Wrench-A-Part",
    ),
  );
  return hash;
}

export async function retainWrenchApartAccepted(
  archive: WrenchApartAcceptedArchive,
  token: string,
) {
  const blob = Buffer.from(JSON.stringify(archive));
  const pathname = `${prefix}/${archive.day}/${archive.runId}/accepted-${wrenchApartDigest(blob)}.json`;
  await retainPrivateCrawlBlob(
    pathname,
    blob,
    token,
    "application/json",
    "Wrench-A-Part",
  );
}
