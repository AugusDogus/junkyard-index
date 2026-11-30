export interface DocumentContext {
  readonly apiFetch: typeof globalThis.fetch;
}

declare module "@tanstack/react-start" {
  interface Register {
    server: { requestContext: DocumentContext };
  }
}
