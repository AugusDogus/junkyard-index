import { readDecoded, type SnapshotReader } from "../yard-snapshots/reader.ts";
import { SiteSnapshotFormat } from "./format.ts";

/** Never kept between requests. The index is what decides which version is current. */
export const readSiteIndex = (reader: SnapshotReader) =>
  readDecoded(reader, SiteSnapshotFormat.indexKey, SiteSnapshotFormat.decodeIndex);
