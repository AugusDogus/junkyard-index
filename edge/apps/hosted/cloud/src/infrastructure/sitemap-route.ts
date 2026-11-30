export const sitemapKind = (path: string) => {
  switch (path) {
    case "/cars/sitemap.xml":
      return "cars";
    case "/junkyards/sitemap.xml":
      return "hubs";
    case "/chains/sitemap.xml":
      return "chains";
    default:
      return null;
  }
};
