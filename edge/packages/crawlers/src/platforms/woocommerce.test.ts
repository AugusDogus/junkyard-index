import { describe, expect, test } from "bun:test";
import { extractCanonicalLinks, extractDirectText, parseWooCatalogPage } from "./woocommerce.ts";

describe("woocommerce platform helpers", () => {
  test("parses WooCommerce catalog page, range, cards, and pagination", () => {
    const html = [
      '<p class="woocommerce-result-count">Showing 1–2 of 3 results</p>',
      '<ul class="products">',
      '<li class="product product_cat-vehicles"><a href="https://shop.test/shop/car-1/"><h2 class="woocommerce-loop-product__title">2015 Honda Accord</h2><img alt="2015 Honda Accord" src="/a.jpg" /></a></li>',
      '<li class="product product_cat-vehicles"><a href="https://shop.test/shop/car-2/"><h2 class="woocommerce-loop-product__title">2016 Ford F-150</h2></a></li>',
      "</ul>",
      '<nav class="woocommerce-pagination">',
      '<span aria-current="page" class="page-numbers current">1</span>',
      '<a class="page-numbers" href="https://shop.test/shop/page/2/?cat=vehicles">2</a>',
      '<a class="next page-numbers" href="https://shop.test/shop/page/2/?cat=vehicles">&rarr;</a>',
      "</nav>",
    ].join("");

    const parsed = parseWooCatalogPage(html, {
      label: "Demo",
      page: 1,
      pageSize: 2,
      maxPages: 10,
      requiredCardClass: "product_cat-vehicles",
      parseCatalogPage: (href) => {
        if (href === "https://shop.test/shop/?cat=vehicles") return 1;
        const m = /^https:\/\/shop\.test\/shop\/page\/(\d+)\/\?cat=vehicles$/u.exec(href);

        return m?.[1] !== undefined ? Number(m[1]) : null;
      },
      isProductUrl: (href) => /^https:\/\/shop\.test\/shop\/[a-z0-9-]+\/$/u.test(href),
    });

    expect(parsed.total).toBe(3);
    expect(parsed.lastPage).toBe(2);
    expect(parsed.nextUrl).toBe("https://shop.test/shop/page/2/?cat=vehicles");
    expect(parsed.posts.length).toBe(2);
    expect(parsed.posts[0]?.titles).toEqual(["2015 Honda Accord"]);
  });

  test("extracts canonical links and direct breadcrumb leaf text", () => {
    const html =
      '<link rel="canonical" href="https://shop.test/shop/a/" /><meta property="og:url" content="https://shop.test/shop/a/" />';

    expect(extractCanonicalLinks(html)).toEqual([
      { boundary: "canonical", value: "https://shop.test/shop/a/" },
      { boundary: "og:url", value: "https://shop.test/shop/a/" },
    ]);

    expect(extractDirectText('<a href="/">Home</a> / 2015 Honda Accord').trim()).toBe(
      "/ 2015 Honda Accord",
    );
  });
});
