export interface DocumentContext {
  readonly apiFetch: (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>;
}

declare module "@tanstack/react-start" {
  interface Register {
    server: { requestContext: DocumentContext };
  }
}
