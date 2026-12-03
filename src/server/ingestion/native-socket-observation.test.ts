import { expect, test } from "bun:test";
import { channel } from "node:diagnostics_channel";
import { observeNativeSocket } from "./native-socket-observation";

async function observeTransfer() {
  const target = new URL("https://fixture.invalid/catalog");
  const { trace, result } = observeNativeSocket(
    target.href,
    "GET",
    async () => {
      const request = {
        origin: target.origin,
        path: target.pathname,
        method: "GET",
      };
      channel("undici:request:create").publish({ request });
      channel("undici:client:sendHeaders").publish({ request });
      channel("undici:request:headers").publish({
        request,
        response: { statusCode: 200 },
      });
      channel("undici:request:trailers").publish({ request });
    },
  );
  await result;
  return trace;
}

test("observes complete socket transfers across garbage collection", async () => {
  const complete = {
    sends: 1,
    status: 200,
    sentAt: expect.any(Number),
    receivedAt: expect.any(Number),
    finishedAt: expect.any(Number),
  };
  expect(await observeTransfer()).toMatchObject(complete);

  for (let pass = 0; pass < 4; pass++) {
    Bun.gc(true);
    await Bun.sleep(0);
  }

  expect(await observeTransfer()).toMatchObject(complete);
});
