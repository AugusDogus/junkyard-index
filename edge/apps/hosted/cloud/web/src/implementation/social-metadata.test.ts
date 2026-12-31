import { socialCardUrl } from "@junkyard-index/marketing/social-card";
import { describe, expect, test } from "bun:test";
import { AuthPage } from "../contracts/auth-page.ts";
import { authHead } from "./auth/metadata.ts";
import { bountiesHead } from "./bounties/metadata.ts";
import { searchHead } from "./search/metadata.ts";

describe("shared versioned social card metadata", () => {
  test("search, bounties, and auth heads all emit the shared versioned socialCardUrl", () => {
    const heads = [
      searchHead(false),
      searchHead(true),
      bountiesHead(false),
      bountiesHead(true),
      authHead("sign-in"),
      authHead("sign-up"),
      authHead("forgot-password"),
      authHead("reset-password"),
    ];

    expect(Object.keys(AuthPage.pages).sort()).toEqual([
      "forgot-password",
      "reset-password",
      "sign-in",
      "sign-up",
    ]);

    for (const head of heads) {
      expect(head.meta).toContainEqual({ property: "og:image", content: socialCardUrl });
      expect(head.meta).toContainEqual({ name: "twitter:image", content: socialCardUrl });
    }
  });
});
