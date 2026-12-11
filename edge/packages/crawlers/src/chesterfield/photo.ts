import { Schema } from "effect";

const payload = Schema.Struct({
  _rails: Schema.Struct({
    message: Schema.NonEmptyString.check(Schema.isMaxLength(1024)),
    pur: Schema.Literals(["blob_id", "variation"]),
  }),
});

const decode = Schema.decodeUnknownSync(payload);

/** Inspect a native signed reference without changing its signature or expiry. */
export function chesterfieldPhotoIdentity(raw: string): string | null {
  const url = URL.parse(raw);

  if (
    !url ||
    url.origin !== "https://api.yardsmartapp.com" ||
    url.username ||
    url.password ||
    url.search ||
    url.hash
  )
    return null;

  const match =
    /^\/rails\/active_storage\/representations\/redirect\/([^/]+)\/([^/]+)\/[^/]+$/.exec(
      url.pathname,
    );

  if (!match?.[1] || !match[2]) return null;

  try {
    const values = [match[1], match[2]].map((signed) => {
      if (!/^[A-Za-z0-9_+=-]+--[a-f0-9]{40,128}$/.test(signed)) return null;

      return decode(
        JSON.parse(Buffer.from(signed.split("--")[0] ?? "", "base64url").toString("utf8")),
      )._rails;
    });

    return values[0]?.pur === "blob_id" && values[1]?.pur === "variation"
      ? values[0].message
      : null;
  } catch {
    return null;
  }
}
