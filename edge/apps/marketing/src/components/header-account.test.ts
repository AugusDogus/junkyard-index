import { expect, test } from "bun:test";
import {
  ACCOUNT_HINT_COOKIE,
  clearAccountHintSetCookie,
  decodeAccountHint,
  decodeHeaderSlot,
  encodeAccountHint,
  encodeHeaderSlot,
  hasAccountHintCookieInHeader,
  parseAccountHintFromCookieHeader,
  renderEdgeAccountSlotHtml,
  signOutAccount,
} from "./header-account.ts";

test("account hint cookie round-trips valid display identity and rejects malformed or non-http images", () => {
  const encoded = encodeAccountHint({
    name: "Augie",
    email: "the@aug.dog",
    image: "https://cdn.discordapp.com/avatars/123/abc.png",
  });

  expect(decodeAccountHint(encoded)).toEqual({
    name: "Augie",
    email: "the@aug.dog",
    image: "https://cdn.discordapp.com/avatars/123/abc.png",
  });

  const withJsImage = encodeAccountHint({
    name: "Augie",
    email: "the@aug.dog",
    image: "javascript:alert(1)",
  });

  expect(decodeAccountHint(withJsImage)?.image).toBeNull();
  expect(decodeAccountHint("not-valid-json")).toBeNull();
  expect(decodeAccountHint("%E0%A4%A")).toBeNull();

  const header = `other=1; ${ACCOUNT_HINT_COOKIE}=${encoded}; theme=dark`;
  expect(hasAccountHintCookieInHeader(header)).toBe(true);
  expect(parseAccountHintFromCookieHeader(header)?.email).toBe("the@aug.dog");
  expect(clearAccountHintSetCookie(true)).toContain("Max-Age=0");
  expect(clearAccountHintSetCookie(true)).toContain("Secure");
});

test("SSR header slot round-trips guest, pending, and account states safely", () => {
  expect(decodeHeaderSlot(undefined)).toEqual({ state: "guest" });
  expect(decodeHeaderSlot(encodeHeaderSlot({ state: "guest" }))).toEqual({ state: "guest" });
  expect(decodeHeaderSlot(encodeHeaderSlot({ state: "pending" }))).toEqual({ state: "pending" });

  const encoded = encodeHeaderSlot({
    state: "account",
    account: { name: "Augie", email: "the@aug.dog", image: null },
  });

  expect(decodeHeaderSlot(encoded)).toEqual({
    state: "account",
    account: { name: "Augie", email: "the@aug.dog", image: null },
  });

  expect(decodeHeaderSlot("account:corrupt")).toEqual({ state: "pending" });
});

test("edge HTML slot escapes attributes and renders avatar or neutral pending ring", () => {
  expect(renderEdgeAccountSlotHtml({ state: "guest" })).toBeNull();

  const pending = renderEdgeAccountSlotHtml({ state: "pending" });
  expect(pending).toContain('data-account-ssr="pending"');
  expect(pending).toContain('aria-busy="true"');
  expect(pending).toContain('class="relative flex shrink-0 items-center"');
  expect(pending).not.toContain("inline-flex");

  const withAvatar = renderEdgeAccountSlotHtml({
    state: "account",
    account: {
      name: 'Augie "Boss" <script>',
      email: "the@aug.dog",
      image: "https://cdn.discordapp.com/avatars/123/abc.png",
    },
  });

  expect(withAvatar).toContain('data-account-ssr="hint"');
  expect(withAvatar).toContain('class="relative flex shrink-0 items-center"');
  expect(withAvatar).not.toContain("inline-flex");
  expect(withAvatar).toContain('src="https://cdn.discordapp.com/avatars/123/abc.png"');
  expect(withAvatar).toContain("&quot;Boss&quot; &lt;script&gt;");
  expect(withAvatar).not.toContain("<script>");
});

test("signOutAccount drains the sign-out response body before navigating home", async () => {
  const events: string[] = [];
  let finishBody: (() => void) | undefined;

  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      finishBody = () => {
        events.push("body-chunk");
        controller.enqueue(new TextEncoder().encode('{"success":true}'));
        controller.close();
      };
    },
  });

  const pending = signOutAccount({
    clearLocalState: () => {
      events.push("clear");
    },
    fetchImpl: async (input, init) => {
      events.push(`fetch:${init.method}:${input}`);

      return new Response(body, {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    },
    assignLocation: (url) => {
      events.push(`assign:${url}`);
    },
  });

  await Promise.resolve();
  await Promise.resolve();

  expect(events).toEqual(["clear", "fetch:POST:/api/auth/sign-out"]);
  expect(finishBody).toBeDefined();
  finishBody?.();
  await pending;

  expect(events).toEqual([
    "clear",
    "fetch:POST:/api/auth/sign-out",
    "body-chunk",
    "clear",
    "assign:/",
  ]);
});
