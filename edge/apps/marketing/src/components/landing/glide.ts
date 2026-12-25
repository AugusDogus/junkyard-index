import type { EmblaCarouselType } from "embla-carousel";

const pixelsPerSecond = 51;

/**
 * Moves the carousel's track at a steady pace on the browser's compositor, so
 * the page's main thread works only when the motion starts and stops. Embla
 * still owns the position in between: it takes over where the track is when the
 * visitor hovers, drags or tabs into it.
 */
export function glide(carousel: EmblaCarouselType) {
  let animations: Animation[] = [];

  const stop = () => {
    const [track] = animations;

    if (!track) return;

    const engine = carousel.internalEngine();
    const { limit, target } = engine;
    const progress = track.effect?.getComputedTiming().progress ?? 0;
    target.set(limit.max - progress * limit.length);

    for (const position of [engine.location, engine.previousLocation, engine.offsetLocation])
      position.set(target);
    engine.index.set(engine.scrollTarget.byDistance(0, false).index);

    if (engine.options.loop) engine.slideLooper.loop();
    engine.translate.to(target.get());

    for (const animation of animations) animation.cancel();
    animations = [];
  };

  const play = () => {
    const { animation, limit, location, options, slideLooper } = carousel.internalEngine();

    if (animations.length > 0 || limit.length === 0) return;
    animation.stop();

    const timing = {
      duration: (limit.length / pixelsPerSecond) * 1000,
      iterations: options.loop ? Infinity : 1,
      fill: "forwards",
    } as const;

    const track = carousel.containerNode().animate(
      [limit.max, limit.min].map((x) => ({ transform: `translate3d(${x}px, 0, 0)` })),
      timing,
    );

    animations = [track];

    // Embla fills the end of the track by moving its first slides there. They
    // move while they are out of sight, and return as the track starts over.
    if (options.loop)
      for (const { index, loopPoint } of slideLooper.loopPoints) {
        const slide = carousel.slideNodes()[index];

        if (!slide) continue;
        const moved = { transform: `translate3d(${limit.length}px, 0, 0)` };

        animations.push(
          slide.animate(
            [
              { transform: "translate3d(0, 0, 0)", easing: "step-end" },
              { ...moved, offset: (limit.max - loopPoint) / limit.length },
              moved,
            ],
            timing,
          ),
        );
      }

    // One start time keeps the slides and the track in the same frame.
    const progress = Math.min(Math.max((limit.max - location.get()) / limit.length, 0), 1);
    const startTime = Number(document.timeline.currentTime) - progress * timing.duration;

    for (const animation of animations) animation.startTime = startTime;
    track.addEventListener("finish", stop);
  };

  return { play, stop };
}
