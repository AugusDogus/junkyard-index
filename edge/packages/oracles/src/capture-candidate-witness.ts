import { candidateObserver } from "./candidate-observer.ts";
import { CaptureFailed } from "./private-capture.ts";

try {
  const [directory, slot, buyerSha256, workerVersion, ...rest] = process.argv.slice(2);

  if (
    !directory ||
    !slot ||
    !/^(?:[0-3][0-9]|4[0-7])$/u.test(slot) ||
    !buyerSha256 ||
    !/^[a-f0-9]{64}$/u.test(buyerSha256) ||
    !workerVersion ||
    !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/u.test(workerVersion) ||
    rest.length
  )
    throw new CaptureFailed({
      message:
        "Pass the private evidence directory, two-digit hour, immutable buyer SHA-256 and verified stage Worker version.",
    });
  const run = await candidateObserver();
  console.log(JSON.stringify(await run(directory, Number(slot), workerVersion, buyerSha256)));
} catch (error) {
  console.error(
    error instanceof CaptureFailed
      ? error.message
      : "Candidate capture failed. Check the private roles and the project receipt.",
  );
  process.exitCode = 1;
}
