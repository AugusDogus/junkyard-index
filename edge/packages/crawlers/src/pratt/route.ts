import type { PrattControl } from "./record.ts";

function modelPath(path: string, spelling: string) {
  const parts = path.split("/");
  const model = parts[3];

  return model
    ? [...parts.slice(0, 3), model.replaceAll("_-and_", spelling), ...parts.slice(4)].join("/")
    : path;
}

// Pratt's published model route keeps its literal label. The server accepts a
// raw ampersand for the model inventory and emits a third spelling on donors.
export const prattModelRequestPath = (path: string) => modelPath(path, "_&_");

export const prattDonorControl = (control: PrattControl) => ({
  ...control,
  path: modelPath(control.path, "_and__"),
});
