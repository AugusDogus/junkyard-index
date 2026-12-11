import { createStartHandler, defaultStreamHandler } from "@tanstack/react-start/server";
import type { DocumentContext } from "./contracts/document.ts";

const render = createStartHandler(defaultStreamHandler);

export default {
  fetch(request: Request, options: { context: DocumentContext }) {
    return render(request, { ...options, inlineCss: new URL(request.url).pathname === "/search" });
  },
};
