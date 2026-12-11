import type { DocumentContext } from "./src/contracts/document.ts";

declare const server: {
  fetch(request: Request, options: { context: DocumentContext }): Promise<Response>;
};

export default server;
