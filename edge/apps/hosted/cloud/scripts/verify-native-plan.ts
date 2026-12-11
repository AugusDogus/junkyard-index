import { readFile } from "node:fs/promises";

const [plan, summary, ...expectedChanges] = process.argv.slice(2);

if (!plan || !summary)
  throw new Error(
    "Usage: bun run check:native-plan <plain plan log> <summary> [<resource action>...]",
  );

const log = await readFile(plan, "utf8");

const messages = log.split(/\r?\n/u).flatMap((line) => {
  const match = /^\[[^\]]+\] INFO \(#\d+\): (.+)$/u.exec(line);

  return match?.[1] ? [match[1]] : [];
});

const summaries = messages.filter((message) => message.startsWith("Plan: "));

if (summaries.length !== 1 || summaries[0] !== "Plan: " + summary)
  throw new Error("Expected one Alchemy plan with summary " + summary + ".");

const changes = messages.filter(
  (message) => message.startsWith("[") && !/^\[[^\]]+\] noop(?: \([^)]+\))?$/u.test(message),
);

if (JSON.stringify(changes.toSorted()) !== JSON.stringify(expectedChanges.toSorted()))
  throw new Error("The Alchemy plan changes differ from the expected resource actions.");
