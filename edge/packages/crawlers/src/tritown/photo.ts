import { TRITOWN_ORIGIN } from "./yard.ts";

export function tritownVehiclePhoto(raw: string | null) {
  const url = raw ? URL.parse(raw) : null;

  return url &&
    url.origin === TRITOWN_ORIGIN &&
    !url.username &&
    !url.password &&
    !url.search &&
    !url.hash &&
    !/(?:placeholder|no[-_ ]?(?:image|photo)|coming[-_ ]?soon|logo)/i.test(url.pathname) &&
    /^\/wp-content\/uploads\/\d{4}\/\d{2}\/[^/]+\.(?:jpe?g|png|webp)$/i.test(url.pathname)
    ? url.href
    : null;
}
