function settled(img: HTMLImageElement, loaded: boolean) {
  const container = img.parentElement;

  if (!container) return;

  if (loaded) {
    container.querySelector("[data-photo-loading]")?.remove();

    return;
  }

  const original = img.dataset.original;

  if (original && img.getAttribute("src") !== original) {
    img.referrerPolicy = "no-referrer";
    img.src = original;

    return;
  }

  const label = document.createElement("span");
  label.className = "text-ink-3 absolute inset-0 grid place-items-center px-1 text-center text-xs";
  label.textContent = "No photo";
  container.replaceChildren(label);
}

for (const img of document.querySelectorAll<HTMLImageElement>("img[data-yard-photo]")) {
  img.addEventListener("load", () => settled(img, true));
  img.addEventListener("error", () => settled(img, false));

  if (img.complete) settled(img, img.naturalWidth > 0);
}
