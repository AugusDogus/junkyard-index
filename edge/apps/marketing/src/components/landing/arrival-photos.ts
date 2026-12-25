/**
 * Clears a photo's placeholder once it loads. A photo that the resizing proxy
 * cannot serve, or has not served four seconds after it nears the screen, falls
 * back to the yard's own copy, and then to the "No photo" panel.
 */
export function settlePhoto(image: HTMLImageElement, missing: HTMLTemplateElement) {
  let original = image.dataset.original;
  let timer: number | undefined;

  const observer = new IntersectionObserver(
    (entries) => {
      // A callback can still be queued after the photo loaded or fell back.
      if (!original || !entries.some((entry) => entry.isIntersecting)) return;
      observer.disconnect();
      timer = window.setTimeout(fail, 4000);
    },
    { rootMargin: "200px" },
  );

  const stopWaiting = () => {
    observer.disconnect();
    window.clearTimeout(timer);
  };

  function fail() {
    stopWaiting();

    if (!original) {
      image.parentElement?.replaceWith(missing.content.cloneNode(true));

      return;
    }

    image.referrerPolicy = "no-referrer";
    image.removeAttribute("srcset");
    image.removeAttribute("sizes");
    image.src = original;
    original = undefined;
  }

  const load = () => {
    stopWaiting();
    original = undefined;
    image.parentElement?.querySelector("[data-photo-loading]")?.remove();
  };

  image.addEventListener("load", load);
  image.addEventListener("error", fail);

  if (original) observer.observe(image);

  if (!image.complete) return;

  if (image.naturalWidth) load();
  else fail();
}
