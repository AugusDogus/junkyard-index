import { Effect, Fiber } from "effect";
import {
  HttpClientRequest,
  HttpClientResponse,
  HttpServerRequest,
  HttpServerResponse,
} from "effect/http";
import { SqlClient } from "effect/sql";
import { type AskSaveWorker, saveResponse } from "./remote-save.ts";

/**
 * The save Worker, in this process. Only text crosses, as over a service binding, and it carries
 * on when its caller stops waiting.
 */
export const inProcessSaveWorker = Effect.map(SqlClient.SqlClient, (sql): AskSaveWorker =>
  Effect.fnUntraced(function* (request) {
    const web = yield* HttpClientRequest.toWeb(request);

    const running = yield* saveResponse.pipe(
      Effect.provideService(HttpServerRequest.HttpServerRequest, HttpServerRequest.fromWeb(web)),
      Effect.provideService(SqlClient.SqlClient, sql),
      Effect.forkDetach,
    );

    return HttpClientResponse.fromWeb(
      request,
      HttpServerResponse.toWeb(yield* Fiber.join(running)),
    );
  }),
);
