import { expect, test } from "bun:test";
import { HttpServerResponse } from "effect/http";
import {
  deserializeRequest,
  serializedResponseText,
  serializedResponseToHttp,
  serializedResponseToWeb,
  serializeRequestInit,
  serializeResponse,
} from "./rpc-http.ts";

test("serializeRequestInit and deserializeRequest preserve method, headers, and POST body", async () => {
  const payload = new TextEncoder().encode(JSON.stringify({ email: "user@example.com" }));

  const wire = serializeRequestInit("https://junkyardindex.com/api/auth/sign-in/email", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      cookie: "session=abc",
    },
    body: payload,
  });

  expect(wire.method).toBe("POST");
  expect(wire.body).toBeInstanceOf(Uint8Array);

  const req = deserializeRequest(wire);

  expect(req.url).toBe("https://junkyardindex.com/api/auth/sign-in/email");
  expect(req.method).toBe("POST");
  expect(req.headers.get("content-type")).toBe("application/json");
  expect(req.headers.get("cookie")).toBe("session=abc");
  expect(await req.text()).toBe('{"email":"user@example.com"}');
});

test("serializeResponse and serializedResponseToHttp preserve multiple Set-Cookie headers without streaming", async () => {
  const cookies = [
    "__Secure-better-auth.session_token=abc.def; Max-Age=604800; Path=/; HttpOnly; Secure; SameSite=Lax",
    "__Secure-better-auth.state=; Max-Age=0; Path=/; HttpOnly; Secure; SameSite=Lax",
  ];

  const raw = new Response(JSON.stringify({ ok: true }), {
    status: 200,
    headers: [
      ["content-type", "application/json; charset=utf-8"],
      ["cache-control", "no-store"],
      ...cookies.map((cookie): [string, string] => ["set-cookie", cookie]),
    ],
  });

  const wire = await serializeResponse(raw);

  expect(wire.status).toBe(200);
  expect(wire.body).toBeInstanceOf(Uint8Array);
  expect(serializedResponseText(wire)).toBe('{"ok":true}');

  const httpResponse = serializedResponseToHttp(wire, [
    "jyi_account_hint=; Max-Age=0; Path=/; Secure; SameSite=Lax",
  ]);

  expect(httpResponse.body._tag).toBe("Uint8Array");

  const web = HttpServerResponse.toWeb(httpResponse);

  expect(web.status).toBe(200);
  expect(web.headers.get("content-type")).toBe("application/json; charset=utf-8");
  expect(web.headers.get("cache-control")).toBe("no-store");
  expect(web.headers.getSetCookie()).toEqual([
    ...cookies,
    "jyi_account_hint=; Max-Age=0; Path=/; Secure; SameSite=Lax",
  ]);
  expect(await web.text()).toBe('{"ok":true}');
});

test("serializeResponse cancels stream bodies when withoutBody is set and handles 204/308 cleanly", async () => {
  let cancelled = false;

  const streamed = new Response(
    new ReadableStream({
      cancel() {
        cancelled = true;
      },
    }),
    {
      status: 200,
      headers: { "content-type": "text/html; charset=utf-8" },
    },
  );

  const headWire = await serializeResponse(streamed, { withoutBody: true });

  expect(cancelled).toBeTrue();
  expect(headWire.body).toBeNull();

  const headHttp = serializedResponseToHttp(headWire);

  expect(headHttp.body._tag).toBe("Empty");
  expect(HttpServerResponse.toWeb(headHttp).headers.get("content-type")).toBe(
    "text/html; charset=utf-8",
  );

  const noContent = await serializeResponse(new Response(null, { status: 204 }));

  expect(noContent.body).toBeNull();
  expect(serializedResponseToWeb(noContent).status).toBe(204);
  expect(serializedResponseToHttp(noContent).body._tag).toBe("Empty");
});
