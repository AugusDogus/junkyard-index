// The Docker CLI reaches the VM's Unix socket. The image has only loopback.
// Stream the source into the parser without building another 50 MiB input in its cgroup.
import { spawnSync } from "node:child_process";
import { digest } from "./hollanderstores-golden-archive.mjs";

const pageLimit = 32 * 1024 * 1024;
export const historicalBasicYards = ["aabcoautoparts", "flap", "nwaupiautoparts", "pascoauto", "strickerauto"];

const submit = `
  const response = await fetch("http://127.0.0.1:8080/v1/" + process.env.ROSTER_YARD + "/card", {
    method: "POST",
    redirect: "error",
    headers: {
      "Content-Type": "application/octet-stream",
      "X-Roster-Bytes": process.env.ROSTER_BYTES,
      "X-Roster-Sha256": process.env.ROSTER_SHA256,
    },
    body: Bun.stdin.stream(),
    signal: AbortSignal.timeout(300000),
  });
  if (response.status !== 200 || !response.body || response.headers.has("content-encoding") || response.headers.has("content-range") ||
      response.headers.get("content-type")?.split(";")[0] !== "application/json") process.exit(1);
  const size = response.headers.get("x-page-bytes");
  const sha = response.headers.get("x-page-sha256");
  if (response.headers.get("content-length") !== size || !/^[1-9][0-9]*$/.test(size) || Number(size) > ${pageLimit} ||
      !/^[a-f0-9]{64}$/.test(sha)) process.exit(1);
  const writer = Bun.stdout.writer();
  writer.write(size + " " + sha + "\\n");
  let received = 0;
  for await (const chunk of response.body) {
    received += chunk.byteLength;
    if (received > Number(size)) process.exit(1);
    writer.write(chunk);
    await writer.flush();
  }
  await writer.end();
  if (received !== Number(size)) process.exit(1);
`;

export function parseHistoricalBasic(container, yard, body, receipt) {
  if (!/^[a-f0-9]{64}$/.test(container)) throw Error("Expected a full local parser container ID.");
  if (!historicalBasicYards.includes(yard)) throw Error("Unexpected yard for the private Basic parser.");
  const child = spawnSync(
    "docker",
    [
      "exec",
      "-i",
      "--env",
      "ROSTER_YARD=" + yard,
      "--env",
      "ROSTER_BYTES=" + receipt.bytes,
      "--env",
      "ROSTER_SHA256=" + receipt.sha256,
      container,
      "bun",
      "-e",
      submit,
    ],
    { input: body, maxBuffer: pageLimit + 128, timeout: 310_000 },
  );
  // Never attach the subprocess output to an error. It can contain private rows.
  if (child.error || child.status !== 0)
    throw Error("The private Hollander Basic parser did not return a complete verified page.");
  const framing = child.stdout.indexOf(10);
  if (framing < 0 || framing > 80) throw Error("Basic parser response metadata was missing.");
  const metadata = child.stdout.subarray(0, framing).toString("ascii");
  const page = child.stdout.subarray(framing + 1);
  const sha256 = digest(page);
  if (metadata !== page.length + " " + sha256 || page.length > pageLimit)
    throw Error("Basic parser response failed its byte or digest check.");
  return {
    page: JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(page)),
    bytes: page.length,
    sha256,
  };
}
