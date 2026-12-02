const origin = "https://ario.autorecycler.io";

function href(yard: string, inventoryId: string): string {
  return (
    origin + "/yard/" + encodeURIComponent(yard) + "?inventory=" + encodeURIComponent(inventoryId)
  );
}

/** Old rows carry the marketplace search URL. The yard page opens the vehicle panel directly. */
function resolve(stored: string): string | null {
  const url = URL.parse(stored);

  if (!url || url.origin !== origin || url.username || url.password) return null;

  // URLSearchParams silently replaces malformed escapes, which can change the vehicle ID.
  try {
    decodeURIComponent(url.pathname + url.search);
  } catch {
    return null;
  }

  if (/^\/yard\/[^/]+$/u.test(url.pathname) && url.searchParams.get("inventory")) return stored;

  if (url.pathname !== "/search") return null;

  const yard = url.searchParams.get("yard");
  const id = url.searchParams.get("inv");

  return yard && yard !== "." && yard !== ".." && id ? href(yard, id) : null;
}

export const ArioVehicleLink = { href, resolve } as const;
