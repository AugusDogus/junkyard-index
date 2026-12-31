import { Context } from "effect";
import type { BoatReaderConfig } from "./boat-reader";

export class Database extends Context.Tag("ingestion/Database")<
  Database,
  typeof import("~/lib/db").db | null
>() {}

export interface IngestionConfig {
  betterStackHeartbeatUrl: string | undefined;
  hyperbrowserApiKey: string;
  /** Unset fails every Kernel browser create with `KernelKeyMissing`. */
  kernelApiKey: string | undefined;
  browserUseApiKey?: string | undefined;
  /** Strictly opt-in per-request HTTP proxy URL for IP-blocked connectors. */
  ingestionProxyUrl?: string;
  /** Reads Cloudflare-challenged pages; null fails those reads. */
  boatReader?: BoatReaderConfig | null;
}

export class Config extends Context.Tag("ingestion/Config")<
  Config,
  IngestionConfig
>() {}
