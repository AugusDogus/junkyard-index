export function hollanderPhoto(raw: string | null | undefined) {
  const url = raw ? URL.parse(raw) : null;

  return url &&
    url.protocol === "https:" &&
    url.host === "d1vnbry5hm94g5.cloudfront.net" &&
    !url.username &&
    !url.password &&
    !url.search &&
    !url.hash &&
    !/(?:placeholder|no[-_ ]?(?:image|photo)|coming[-_ ]?soon|logo)/i.test(url.pathname) &&
    /^\/(?:[A-Z0-9]+\/){4}[A-Z0-9]+(?:-T)?\.jpg$/.test(url.pathname)
    ? url.href
    : null;
}
