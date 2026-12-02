import puppeteer, { type ConnectionTransport } from "@cloudflare/puppeteer";
import type * as Cloudflare from "alchemy/Cloudflare";
import type { Effect } from "effect";
import { Predicate } from "effect";
import { browserRender, type Render } from "./browser.ts";

export function cloudflareRender(
  binding: Effect.Success<Cloudflare.Workers.BrowserClient["raw"]>,
): Render {
  return async (page, read) => {
    let readFailed = false;

    try {
      const session = await binding.launch({
        guardrails: { allowedDomains: [] },
        keepAlive: 60_000,
      });

      try {
        const upgraded = await session.webSocket.fetch(
          "https://browser.internal/v1/devtools/browser/" + session.sessionId,
          {
            headers: { upgrade: "websocket" },
          },
        );

        const socket = upgraded.webSocket;

        if (!socket) throw new Error("Could not connect to the restricted browser session.");

        const transport: ConnectionTransport = {
          send: (message) => socket.send(message),
          close: () => socket.close(),
        };

        socket.accept();
        socket.addEventListener("message", (event) => {
          if (Predicate.isString(event.data)) transport.onmessage?.(event.data);
        });
        socket.addEventListener("close", () => transport.onclose?.());

        return await browserRender(() => puppeteer.connect({ transport, protocolTimeout: 45_000 }))(
          page,
          async (href) => {
            try {
              return await read(href);
            } catch (error) {
              readFailed = true;
              throw error;
            }
          },
        );
      } finally {
        await binding.closeSession(session.sessionId);
      }
    } catch (error) {
      if (readFailed) throw error;

      return { kind: "unavailable", reason: "The ordinary browser session could not finish." };
    }
  };
}
