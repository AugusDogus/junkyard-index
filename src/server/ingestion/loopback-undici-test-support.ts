import { once } from "node:events";
import { createServer, type RequestListener } from "node:http";
import { connect } from "node:net";
import { Agent, fetch as undiciFetch } from "undici/index.js";

/** Runs `work` with every fetch sent through the undici package to a local
 * server, whatever host it names. The package reports its sockets on the
 * diagnostics channels the crawler observes, which Bun's own fetch does not.
 * Its connector can only open the local port, so no request can escape. */
export async function withLoopbackUndici(
  listener: RequestListener,
  work: (origin: string) => Promise<void>,
) {
  const server = createServer(listener).listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  if (!address || typeof address === "string")
    throw new Error("The loopback server has no port.");
  const { port } = address;
  const agent = new Agent({
    connect(_options, callback) {
      const socket = connect(port, "127.0.0.1");
      socket.once("connect", () => callback(null, socket));
      socket.once("error", (error) => callback(error, null));
    },
  });
  const originalFetch = globalThis.fetch;
  const loopback = async (input: RequestInfo | URL, init: RequestInit = {}) => {
    if (input instanceof Request)
      throw new Error("Pass a URL and options to the loopback fetch.");
    const { body, method, redirect, signal } = init;
    const sent = await undiciFetch(input, {
      dispatcher: agent,
      method,
      redirect,
      signal,
      headers: [...new Headers(init.headers)],
      body: body
        ? new Uint8Array(await new Response(body).arrayBuffer())
        : undefined,
    });
    const bytes = await sent.arrayBuffer();
    const response = new Response(bytes.byteLength ? bytes : null, {
      status: sent.status,
      headers: [...sent.headers],
    });
    Object.defineProperty(response, "url", { value: sent.url });
    return response;
  };
  globalThis.fetch = Object.assign(loopback, {
    preconnect: originalFetch.preconnect,
  });
  try {
    await work(`http://127.0.0.1:${port}`);
  } finally {
    globalThis.fetch = originalFetch;
    await agent.close();
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}
