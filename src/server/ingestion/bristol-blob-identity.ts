export function bristolIdentityReadback(
  headers: Pick<Headers, "get">,
  read: string,
  written?: string,
) {
  const encoding = headers.get("content-encoding")?.toLowerCase();
  if (encoding && encoding !== "identity") return false;
  // GET supplies an HTTP entity tag. PUT can supply its bare opaque value.
  if (!/^"[!#-~\x80-\xff]+"$/.test(read)) return false;
  if (written === undefined) return true;
  return (
    !written.startsWith("W/") &&
    (written === read || written === read.slice(1, -1))
  );
}
