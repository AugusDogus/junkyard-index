import { WorkerEntrypoint } from "cloudflare:workers";
import { runWithWorkerRecordingsBucket } from "../../src/server/ingestion/page-recorder";
import {
  installWorkerFetchShim,
  observedUpstreamCfRay,
  runWithWorkerFetchDiagnostics,
  UPSTREAM_CF_RAY_HEADER,
} from "./fetch-shim";
import {
  createWorkerHandlerCache,
  type WorkerEnvBindings,
} from "./handler-cache";

installWorkerFetchShim();

const getWorkerHandler = createWorkerHandlerCache();

async function handleWithDiagnostics(
  env: WorkerEnvBindings,
  request: Request,
): Promise<Response> {
  const handler = getWorkerHandler(env);
  return runWithWorkerRecordingsBucket(env.RECORDINGS_BUCKET, () =>
    runWithWorkerFetchDiagnostics(async (diagnostics) => {
      const response = await handler(request);
      const upstreamCfRay = observedUpstreamCfRay(diagnostics);
      if (!upstreamCfRay) return response;
      const headers = new Headers(response.headers);
      headers.set(UPSTREAM_CF_RAY_HEADER, upstreamCfRay);
      return new Response(response.body, {
        status: response.status,
        statusText: response.statusText,
        headers,
      });
    }),
  );
}

export default class IngestionHttpRunnerEntrypoint extends WorkerEntrypoint<WorkerEnvBindings> {
  override async fetch(request: Request): Promise<Response> {
    return handleWithDiagnostics(this.env, request);
  }

  async runChunk(
    body: string,
    authorization: string,
  ): Promise<{ readonly status: number; readonly text: string }> {
    const response = await handleWithDiagnostics(
      this.env,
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
