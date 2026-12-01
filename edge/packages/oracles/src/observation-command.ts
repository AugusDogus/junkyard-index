import { join } from "node:path";
import { capture, judge } from "./observation-capture.ts";
import { readPrivate, requirePrivateDirectory, writeImmutable } from "./observation-files.ts";
import { transport } from "./observation-transport.ts";
import { CaptureFailed } from "./private-capture.ts";

const roleDirectory = "/home/user/observation-roles";

async function role(name: string) {
  const bytes = await readPrivate(join(roleDirectory, name), 64);
  const value = bytes?.toString("ascii");

  if (!value || !/^[0-9a-f]{64}$/.test(value))
    throw new CaptureFailed({ message: "Invalid private observation role file." });

  return value;
}

try {
  const [action, stream, directory, ...rest] = process.argv.slice(2);

  if (
    (action !== "capture" && action !== "judge") ||
    (stream !== "buyer" && stream !== "ssr") ||
    !directory ||
    rest.length
  )
    throw new CaptureFailed({
      message: "Pass capture|judge, buyer|ssr, and an owned private evidence directory.",
    });

  if (action === "judge") {
    const metrics = JSON.stringify(await judge(stream, directory));
    await writeImmutable(directory, stream + "-judge.json", Buffer.from(metrics));
    console.log(metrics);
  } else {
    await requirePrivateDirectory(roleDirectory);

    const client = transport({
      buyer: await role("buyer"),
      ssr: await role("ssr"),
      receipts: await role("receipts"),
    });

    const result = await capture(stream, directory, client, Date.now());
    console.log("durableHours=" + result.durableHours + " final=" + result.final);
  }
} catch (error) {
  console.error(
    error instanceof CaptureFailed
      ? error.message
      : "Observation failed. Check VM connectivity and receipt integrity.",
  );
  process.exitCode = 1;
}
