import { WorkerEntrypoint } from "cloudflare:workers";
import { installWorkerFetchShim } from "./fetch-shim";
import {
  createWorkerHandlerCache,
  type WorkerEnvBindings,
} from "./handler-cache";

installWorkerFetchShim();

const getWorkerHandler = createWorkerHandlerCache();

export default class IngestionHttpRunnerEntrypoint extends WorkerEntrypoint<WorkerEnvBindings> {
  override async fetch(request: Request): Promise<Response> {
    const handler = getWorkerHandler(this.env);
    return handler(request);
  }

  async runChunk(
    body: string,
    authorization: string,
  ): Promise<{ readonly status: number; readonly text: string }> {
    const handler = getWorkerHandler(this.env);
    const response = await handler(
      new Request("http://ingestion-http-runner/crawl/chunk", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization,
        },
        body,
      }),
    );
    return { status: response.status, text: await response.text() };
  }
}
