import { YardOsVin } from "@junkyard-index/hosted-cloud-web/yard-os";
import { Option, Predicate, Schema } from "effect";
import { CameraOff, Flashlight, FlashlightOff, ScanBarcode, X } from "lucide-react";
import { useEffect, useRef, useState } from "react";

interface BarcodeDetectionResult {
  readonly rawValue: string;
}

interface BarcodeDetectorInstance {
  readonly detect: (source: HTMLVideoElement) => Promise<readonly BarcodeDetectionResult[]>;
}

interface BarcodeDetectorConstructor {
  new (options: { readonly formats: readonly string[] }): BarcodeDetectorInstance;
}

interface TorchConstraintSet extends MediaTrackConstraintSet {
  readonly torch?: boolean;
}

declare global {
  interface Window {
    readonly BarcodeDetector?: BarcodeDetectorConstructor;
  }
}

const BarcodeDetection = Schema.Array(
  Schema.Struct({
    rawValue: Schema.String,
  }),
);

export interface BarcodeScannerProps {
  readonly open: boolean;
  readonly onDetected: (vin: string) => void;
  readonly onClose: () => void;
}

type ScannerState =
  | { readonly kind: "starting" }
  | { readonly kind: "scanning"; readonly torchSupported: boolean; readonly torchOn: boolean }
  | { readonly kind: "locked"; readonly vin: string }
  | { readonly kind: "unsupported"; readonly message: string }
  | { readonly kind: "error"; readonly message: string };

function scannerHint(state: ScannerState): string {
  switch (state.kind) {
    case "locked":
      return `VIN LOCKED: ${state.vin}`;
    case "starting":
      return "Starting rear camera...";
    case "scanning":
      return "Align barcode inside frame (Code 39, Code 128, DataMatrix, QR)";
    case "unsupported":
    case "error":
      return state.message;
  }
}

export function BarcodeScanner({ open, onDetected, onClose }: BarcodeScannerProps) {
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const trackRef = useRef<MediaStreamTrack | null>(null);
  const [state, setState] = useState<ScannerState>({ kind: "starting" });

  useEffect(() => {
    if (!open) return;

    let cancelled = false;
    let stream: MediaStream | null = null;
    let intervalId: number | null = null;

    async function start() {
      setState({ kind: "starting" });

      const Detector = window.BarcodeDetector;

      if (!Detector || !Predicate.isFunction(Detector)) {
        setState({
          kind: "unsupported",
          message:
            "This browser does not expose the native BarcodeDetector API yet (common on iOS Safari or desktop). Type or paste the 17-character VIN below, or use a 1-tap sample VIN to test live decoding.",
        });

        return;
      }

      if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
        setState({
          kind: "unsupported",
          message:
            "Camera access requires HTTPS and a device with a camera. Type or paste the VIN below instead.",
        });

        return;
      }

      try {
        stream = await navigator.mediaDevices.getUserMedia({
          video: {
            facingMode: { ideal: "environment" },
            width: { ideal: 1920 },
            height: { ideal: 1080 },
          },
          audio: false,
        });

        if (cancelled) {
          for (const track of stream.getTracks()) track.stop();

          return;
        }

        const video = videoRef.current;

        if (!video) return;

        video.srcObject = stream;
        await video.play();

        const [track] = stream.getVideoTracks();
        trackRef.current = track ?? null;

        let torchSupported = false;

        if (track && Predicate.isFunction(track.getCapabilities)) {
          const capabilities = track.getCapabilities();
          torchSupported = "torch" in capabilities;
        }

        setState({ kind: "scanning", torchSupported, torchOn: false });

        const detector = new Detector({
          formats: ["code_39", "code_128", "data_matrix", "qr_code", "pdf417"],
        });

        let busy = false;

        intervalId = window.setInterval(() => {
          if (cancelled || busy || !video || video.readyState < 2) return;

          busy = true;

          void detector
            .detect(video)
            .then((raw) => {
              if (cancelled) return;

              const parsed = Schema.decodeUnknownOption(BarcodeDetection)(raw);

              if (Option.isNone(parsed)) return;

              for (const item of parsed.value) {
                const vin = YardOsVin.extractFromScan(item.rawValue);

                if (vin) {
                  if (intervalId !== null) window.clearInterval(intervalId);

                  if (Predicate.isFunction(navigator.vibrate)) navigator.vibrate(60);

                  setState({ kind: "locked", vin });
                  window.setTimeout(() => {
                    if (!cancelled) onDetected(vin);
                  }, 180);

                  return;
                }
              }
            })
            .catch(() => undefined)
            .finally(() => {
              busy = false;
            });
        }, 160);
      } catch {
        if (!cancelled) {
          setState({
            kind: "error",
            message:
              "Camera permission was denied or no rear camera is available. Check browser camera permissions or enter the VIN manually.",
          });
        }
      }
    }

    void start();

    return () => {
      cancelled = true;

      if (intervalId !== null) window.clearInterval(intervalId);

      if (stream) {
        for (const track of stream.getTracks()) track.stop();
      }

      trackRef.current = null;
    };
  }, [open, onDetected]);

  if (!open) return null;

  function toggleTorch() {
    const track = trackRef.current;

    if (!track || state.kind !== "scanning" || !state.torchSupported) return;

    const nextTorch = !state.torchOn;
    const constraints: TorchConstraintSet = { torch: nextTorch };

    void track
      .applyConstraints({
        advanced: [constraints],
      })
      .then(() => {
        setState({ kind: "scanning", torchSupported: true, torchOn: nextTorch });
      })
      .catch(() => undefined);
  }

  return (
    <div
      className="fixed inset-0 z-50 flex flex-col bg-zinc-950 text-zinc-50"
      role="dialog"
      aria-modal="true"
      aria-label="VIN barcode camera scanner"
    >
      <div className="flex items-center justify-between border-b border-zinc-800 px-4 py-3">
        <div className="flex items-center gap-2">
          <ScanBarcode className="size-5 text-amber-400" aria-hidden="true" />
          <span className="font-mono text-sm font-semibold uppercase">
            Scan Door Jamb / Dash VIN
          </span>
        </div>
        <div className="flex items-center gap-2">
          {state.kind === "scanning" && state.torchSupported && (
            <button
              type="button"
              onClick={toggleTorch}
              aria-label={state.torchOn ? "Turn flashlight off" : "Turn flashlight on"}
              className="yard-press flex min-h-11 min-w-11 items-center justify-center rounded-lg border border-zinc-700 bg-zinc-900 px-3 text-zinc-100"
            >
              {state.torchOn ? (
                <FlashlightOff className="size-5 text-amber-400" aria-hidden="true" />
              ) : (
                <Flashlight className="size-5" aria-hidden="true" />
              )}
            </button>
          )}
          <button
            type="button"
            onClick={onClose}
            aria-label="Close scanner"
            className="yard-press flex min-h-11 min-w-11 items-center justify-center rounded-lg border border-zinc-700 bg-zinc-900 text-zinc-100"
          >
            <X className="size-5" aria-hidden="true" />
          </button>
        </div>
      </div>

      <div className="relative flex flex-1 items-center justify-center overflow-hidden bg-black">
        <video ref={videoRef} playsInline muted className="size-full object-cover" />

        {(state.kind === "scanning" || state.kind === "starting" || state.kind === "locked") && (
          <div className="pointer-events-none absolute inset-0 flex flex-col items-center justify-center p-6">
            <div
              className={`relative h-32 w-full max-w-md rounded-xl border-2 ${
                state.kind === "locked"
                  ? "border-emerald-400 bg-emerald-500/15"
                  : "border-amber-400"
              }`}
            >
              <div className="absolute top-1/2 right-4 left-4 h-0.5 bg-amber-400/80" />
            </div>
            <p className="mt-4 rounded-md bg-zinc-950/85 px-3 py-1.5 font-mono text-xs text-zinc-100">
              {scannerHint(state)}
            </p>
          </div>
        )}

        {(state.kind === "unsupported" || state.kind === "error") && (
          <div className="absolute inset-0 flex items-center justify-center bg-zinc-950 p-6">
            <div className="max-w-md rounded-xl border-2 border-zinc-700 bg-zinc-900 p-6 text-left">
              <CameraOff className="size-7 text-amber-400" aria-hidden="true" />
              <h2 className="mt-3 text-lg font-semibold text-balance text-white">
                {state.kind === "unsupported"
                  ? "Live barcode API unavailable"
                  : "Camera unavailable"}
              </h2>
              <p className="mt-2 text-sm leading-relaxed text-pretty text-zinc-300">
                {state.message}
              </p>
              <button
                type="button"
                onClick={onClose}
                className="yard-press mt-5 flex min-h-12 w-full items-center justify-center rounded-lg bg-amber-500 px-4 font-semibold text-zinc-950"
              >
                Enter or Paste VIN Manually
              </button>
            </div>
          </div>
        )}
      </div>
    </div>
  );
}
