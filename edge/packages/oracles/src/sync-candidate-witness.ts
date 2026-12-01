import { candidateDue } from "./candidate-due.ts";
import { candidateObserver } from "./candidate-observer.ts";
import { EXPIRES, WINDOW_END } from "./hourly-shadow-inputs.ts";
import { requirePrivateDirectory, writeImmutable } from "./observation-files.ts";
import { slotName } from "./observation-transport.ts";
import { CaptureFailed } from "./private-capture.ts";

try {
  const [action, directory, version, ...rest] = process.argv.slice(2);

  if (
    !action ||
    (action !== "due" && !/^(?:[0-3][0-9]|4[0-7])$/u.test(action)) ||
    !directory ||
    !version ||
    !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/u.test(version) ||
    rest.length
  )
    throw new CaptureFailed({
      message:
        "Pass due or a two-digit hour, private evidence directory and verified Worker version.",
    });
  const now = Date.now();

  if (now >= EXPIRES)
    throw new CaptureFailed({
      message:
        "The candidate observer is expired. Use the private evidence archive for offline evaluation.",
    });
  await requirePrivateDirectory(directory);
  const slots = action === "due" ? await candidateDue(directory, now) : [Number(action)];
  const run = await candidateObserver();
  let failed = 0;

  for (const index of slots) {
    try {
      console.log(JSON.stringify(await run(directory, index, version)));
    } catch (error) {
      console.error(
        "Candidate hour " +
          slotName(index) +
          ": " +
          (error instanceof CaptureFailed
            ? error.message
            : "Capture failed. Check the scoped relay and private branch connection."),
      );
      failed++;
    }
  }

  if (failed) process.exitCode = 1;
  else if (
    action === "due" &&
    now >= WINDOW_END + 720_000 &&
    !(await candidateDue(directory, now)).length
  )
    await writeImmutable(directory, "candidate-final.verified", Buffer.from("durableHours=48"));
} catch (error) {
  console.error(
    error instanceof CaptureFailed
      ? error.message
      : "Candidate observer failed. Check its private archive, role files and connectivity.",
  );
  process.exitCode = 1;
}
