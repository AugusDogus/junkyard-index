import { createCipheriv, pbkdf2Sync } from "node:crypto";
import type { Schema } from "effect";

/** Bubble-hosted AutoRecycler app id (Bubble `appname`). */
export const AUTORECYCLER_BUBBLE_APP_NAME = "autoscrapzen";

export interface BubbleObfuscatedBody {
  readonly z: string;
  readonly y: string;
  readonly x: string;
}

function encryptAesCbcPkcs7(
  keyMaterial: string,
  ivMaterial: string,
  plaintext: string,
  appname: string,
): string {
  const derivedKey = pbkdf2Sync(keyMaterial, appname, 7, 32, "md5");
  const derivedIv = pbkdf2Sync(ivMaterial, appname, 7, 16, "md5");
  const cipher = createCipheriv("aes-256-cbc", derivedKey, derivedIv);

  return Buffer.concat([cipher.update(plaintext, "utf8"), cipher.final()]).toString("base64");
}

/**
 * Build `{ z, y, x }` for JSON-serializable payloads on Bubble `/elasticsearch/*` endpoints.
 */
export function encryptBubbleObfuscatedBody(
  data: Schema.Json,
  appname: string = AUTORECYCLER_BUBBLE_APP_NAME,
  options?: { readonly timestampMs?: number | undefined; readonly randomIv?: number | undefined },
): BubbleObfuscatedBody {
  const version = "1";
  const curTs = String(options?.timestampMs ?? Date.now());
  const timestampVersion = `${curTs}_${version}`;
  const key = appname + curTs;
  const iv = String(options?.randomIv ?? Math.random());

  return {
    z: encryptAesCbcPkcs7(key, iv, JSON.stringify(data), appname),
    y: encryptAesCbcPkcs7(appname, "po9", timestampVersion, appname),
    x: encryptAesCbcPkcs7(appname, "fl1", iv, appname),
  };
}
