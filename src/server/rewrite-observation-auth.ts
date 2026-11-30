import { createHash, timingSafeEqual } from "node:crypto";

export function fixedToken(request: Request, digest: string | undefined) {
  if (!digest || !/^[0-9a-f]{64}$/.test(digest)) return null;
  const match = /^Bearer ([a-f0-9]{64})$/.exec(
    request.headers.get("authorization") ?? "",
  );
  const token = match?.[1];
  if (
    !token ||
    !timingSafeEqual(
      createHash("sha256").update(token).digest(),
      Buffer.from(digest, "hex"),
    )
  )
    return null;
  return token;
}
