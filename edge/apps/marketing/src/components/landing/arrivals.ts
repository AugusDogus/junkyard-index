import EmblaCarousel from "embla-carousel";
import AutoScroll from "embla-carousel-auto-scroll";
import { settlePhoto } from "./arrival-photos.ts";

function startCarousel(section: HTMLElement, viewport: HTMLElement) {
  const button = section.querySelector<HTMLButtonElement>("button[aria-pressed]");
  const reducedMotion = window.matchMedia("(prefers-reduced-motion: reduce)");
  let inView = false;
  let hovered = false;
  let paused = false;

  const autoScroll = AutoScroll({
    speed: 0.85,
    startDelay: 0,
    playOnInit: false,
    stopOnInteraction: true,
  });

  const duration = () => (reducedMotion.matches ? 0 : 25);

  const carousel = EmblaCarousel(
    viewport,
    { loop: true, align: "start", dragFree: true, duration: duration() },
    [autoScroll],
  );

  const syncPlayback = () => {
    if (inView && !paused && !hovered && !reducedMotion.matches) autoScroll.play();
    else autoScroll.stop();
  };

  const setPaused = (value: boolean) => {
    paused = value;
    button?.setAttribute("aria-pressed", String(paused));
    button?.setAttribute("aria-label", paused ? "Play recent vehicles" : "Pause recent vehicles");
    syncPlayback();
  };

  const setHovered = (value: boolean) => {
    hovered = value;
    syncPlayback();
  };

  carousel.on("reInit", syncPlayback).on("pointerDown", () => setPaused(true));
  reducedMotion.addEventListener("change", () => carousel.reInit({ duration: duration() }));
  button?.addEventListener("click", () => setPaused(!paused));
  viewport.addEventListener("pointerenter", (event) => {
    if (event.pointerType === "mouse") setHovered(true);
  });
  viewport.addEventListener("pointerleave", () => setHovered(false));
  viewport.addEventListener("focus", () => setPaused(true), true);
  new IntersectionObserver(([entry]) => {
    if (!entry) return;
    inView = entry.isIntersecting;
    syncPlayback();
  }).observe(section);
}

const section = document.querySelector<HTMLElement>("#recent-vehicles");
const viewport = section?.querySelector<HTMLElement>(".recent-vehicles");
const missing = section?.querySelector<HTMLTemplateElement>("template[data-missing-photo]");

if (section && viewport) startCarousel(section, viewport);

if (viewport && missing)
  for (const image of viewport.querySelectorAll("img")) settlePhoto(image, missing);
