import { WorkerEntrypoint } from "cloudflare:workers";
import { createIngestionContainerHandler } from "../ingestion-container/server";
import { CONTAINER_ONLY_SOURCES } from "./container-only-sources";
import { installWorkerFetchShim } from "./fetch-shim";

installWorkerFetchShim();

type WorkerEnvBindings = Record<string, string | undefined>;

function syncProcessEnv(env: WorkerEnvBindings): void {
  for (const [key, value] of Object.entries(env)) {
    if (typeof value === "string") {
      process.env[key] = value;
    }
  }
}

function buildHandler(env: WorkerEnvBindings) {
  syncProcessEnv(env);
  return createIngestionContainerHandler({
    secret: env.INGESTION_CONTAINER_SECRET ?? process.env.INGESTION_CONTAINER_SECRET,
    disallowedSources: CONTAINER_ONLY_SOURCES,
  });
}

export default class IngestionHttpRunnerEntrypoint extends WorkerEntrypoint<WorkerEnvBindings> {
  override async fetch(request: Request): Promise<Response> {
    const handler = buildHandler(this.env);
    return handler(request);
  }

  async runChunk(
    body: string,
    authorization: string,
  ): Promise<{ readonly status: number; readonly text: string }> {
    const handler = buildHandler(this.env);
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
