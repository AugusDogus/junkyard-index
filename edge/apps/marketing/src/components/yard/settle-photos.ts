function disableTriggerForMissingPhoto(container: HTMLElement) {
  const trigger = container.closest<HTMLButtonElement>("button[data-yard-photo-trigger]");

  if (trigger) {
    trigger.disabled = true;
    trigger.classList.remove("cursor-zoom-in");
    trigger.classList.add("cursor-default");
  }

  const row = container.closest<HTMLElement>("[data-yard-vehicle-row]");
  const titleTrigger = row?.querySelector<HTMLButtonElement>("button[data-yard-photo-open]");

  if (titleTrigger) {
    titleTrigger.disabled = true;
    titleTrigger.classList.remove("cursor-pointer", "hover:underline");
    titleTrigger.classList.add("cursor-default");
  }
}

// Loaded with the first failed photo. Pages whose photos all work never ask for it.
const standIns = () => import("../stand-in/replace-photo.ts");

/** Draws the car over its failed photo, or says there is none when the drawing fails as well. */
async function showStandIn(container: HTMLElement) {
  const drawn = await standIns()
    .then(({ drawStandIn }) => drawStandIn(container, container, "thumb"))
    .catch(() => false);

  if (drawn) return;

  const label = document.createElement("span");
  label.className = "text-ink-3 absolute inset-0 grid place-items-center px-1 text-center text-xs";
  label.textContent = "No photo";
  container.replaceChildren(label);
}

function settled(img: HTMLImageElement, loaded: boolean) {
  const container = img.parentElement;

  if (!container) return;

  if (loaded) {
    img.style.visibility = "";
    container.querySelector("[data-photo-loading]")?.remove();

    return;
  }

  // The loading shimmer stays in view instead of the browser's broken-image mark.
  img.style.visibility = "hidden";
  const original = img.dataset.original;

  if (original && img.getAttribute("src") !== original) {
    img.referrerPolicy = "no-referrer";
    img.src = original;
    // The original may still work. If not, its drawing is ready by then.
    void standIns()
      .then(({ loadStandIn }) => loadStandIn(container))
      .catch(() => false);

    return;
  }

  disableTriggerForMissingPhoto(container);
  void showStandIn(container);
}

for (const img of document.querySelectorAll<HTMLImageElement>("img[data-yard-photo]")) {
  img.addEventListener("load", () => settled(img, true));
  img.addEventListener("error", () => settled(img, false));

  if (img.complete) settled(img, img.naturalWidth > 0);
}

function highResYardPhotoUrl(thumbSrc: string, original: string): string {
  if (thumbSrc.startsWith("https://wsrv.nl/?")) {
    return thumbSrc.replace("w=256&q=75", "w=1400&q=85");
  }

  return original || thumbSrc;
}

interface LightboxElements {
  readonly dialog: HTMLDialogElement;
  readonly title: HTMLHeadingElement;
  readonly subtitle: HTMLParagraphElement;
  readonly frame: HTMLDivElement;
  readonly vin: HTMLSpanElement;
  readonly listing: HTMLAnchorElement;
  readonly bounty: HTMLAnchorElement;
}

let cachedLightbox: LightboxElements | null = null;

function ensureLightbox(): LightboxElements {
  if (cachedLightbox) return cachedLightbox;

  const dialog = document.createElement("dialog");
  dialog.setAttribute("data-yard-lightbox", "true");
  dialog.className =
    "bg-popover text-popover-foreground border-border fixed inset-0 m-auto max-h-[calc(100dvh-2rem)] w-[calc(100%-2rem)] max-w-3xl overflow-y-auto rounded-xl border p-4 text-sm shadow-xl outline-none backdrop:bg-black/50 backdrop:backdrop-blur-xs sm:p-5";

  const wrapper = document.createElement("div");
  wrapper.className = "grid gap-3";

  const header = document.createElement("div");
  header.className = "flex items-start justify-between gap-3";

  const headingGroup = document.createElement("div");
  headingGroup.className = "grid min-w-0 gap-1";

  const title = document.createElement("h2");
  title.className = "text-foreground text-lg leading-tight font-semibold tracking-tight";

  const subtitle = document.createElement("p");
  subtitle.className = "text-muted-foreground text-sm leading-relaxed";

  headingGroup.append(title, subtitle);

  const close = document.createElement("button");
  close.type = "button";
  close.setAttribute("aria-label", "Close photo");
  close.className =
    "text-muted-foreground hover:bg-muted hover:text-foreground inline-flex size-8 shrink-0 cursor-pointer items-center justify-center rounded-lg text-lg leading-none transition-colors focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring";
  close.textContent = "×";
  close.addEventListener("click", () => dialog.close());

  header.append(headingGroup, close);

  const frame = document.createElement("div");
  frame.className =
    "bg-muted/60 border-border relative flex min-h-48 max-h-[66dvh] items-center justify-center overflow-hidden rounded-lg border";

  const footer = document.createElement("div");
  footer.className =
    "border-border flex flex-col gap-3 border-t pt-3 sm:flex-row sm:items-center sm:justify-between";

  const vin = document.createElement("span");
  vin.className = "text-foreground font-mono text-xs select-all";

  const actions = document.createElement("div");
  actions.className = "flex flex-wrap items-center justify-end gap-2";

  const bounty = document.createElement("a");
  bounty.className =
    "border-border bg-background text-foreground hover:bg-muted inline-flex h-8 items-center justify-center gap-1.5 rounded-lg border px-3 text-xs font-medium transition-colors";
  bounty.textContent = "Request a pull";

  const listing = document.createElement("a");
  listing.target = "_blank";
  listing.rel = "noopener noreferrer nofollow";
  listing.className =
    "bg-primary text-primary-foreground hover:bg-primary/90 inline-flex h-8 items-center justify-center gap-1.5 rounded-lg px-3 text-xs font-medium transition-colors";
  listing.textContent = "View yard listing";

  actions.append(bounty, listing);
  footer.append(vin, actions);
  wrapper.append(header, frame, footer);
  dialog.append(wrapper);

  dialog.addEventListener("click", (event) => {
    if (event.target === dialog) dialog.close();
  });

  document.body.append(dialog);
  cachedLightbox = { dialog, title, subtitle, frame, vin, listing, bounty };

  return cachedLightbox;
}

function openLightbox(trigger: HTMLButtonElement) {
  if (trigger.disabled) return;

  const thumbImg = trigger.querySelector<HTMLImageElement>("img[data-yard-photo]");

  if (!thumbImg) return;

  const original = thumbImg.dataset.original?.trim() ?? "";
  const preview = highResYardPhotoUrl(thumbImg.getAttribute("src") ?? "", original);

  if (!preview && !original) return;

  const row = trigger.closest<HTMLElement>("[data-yard-vehicle-row]");
  const list = row?.closest<HTMLElement>("ul[data-yard-list-name]");
  const titleText = row?.querySelector("h3")?.textContent?.trim() ?? "";
  const yardName = list?.dataset.yardListName?.trim() ?? "";
  const yardPlace = list?.dataset.yardListPlace?.trim() ?? "";

  const vinText = row?.querySelector(".select-all")?.textContent?.trim() ?? "";
  const listingHref = row?.querySelector<HTMLAnchorElement>("a[data-yard-listing]")?.href ?? "";

  const subtitleText = [yardName || null, yardPlace || null].filter(Boolean).join(" · ");

  const bountyParams = new URLSearchParams({ new: "1" });

  if (vinText) bountyParams.set("vin", vinText);

  if (yardName) bountyParams.set("yard", yardName);

  const lb = ensureLightbox();
  lb.title.textContent = titleText;
  lb.subtitle.textContent = subtitleText;
  lb.subtitle.hidden = !subtitleText;

  lb.vin.textContent = vinText ? `VIN ${vinText}` : "";
  lb.vin.hidden = !vinText;
  lb.bounty.href = "/bounties?" + bountyParams.toString();

  if (listingHref) {
    lb.listing.href = listingHref;
    lb.listing.hidden = false;
  } else {
    lb.listing.removeAttribute("href");
    lb.listing.hidden = true;
  }

  const img = document.createElement("img");
  img.alt = titleText;
  img.className = "relative z-10 max-h-[66dvh] w-full object-contain";
  let triedOriginal = !preview || preview === original;
  const thumbSrc = thumbImg.currentSrc || thumbImg.getAttribute("src") || "";

  if (thumbSrc && thumbSrc !== (preview || original)) {
    const placeholder = document.createElement("img");
    placeholder.src = thumbSrc;
    placeholder.alt = "";
    placeholder.setAttribute("aria-hidden", "true");
    placeholder.className =
      "pointer-events-none absolute inset-0 size-full object-contain opacity-90";
    img.classList.add("opacity-0", "transition-opacity", "duration-150");
    img.addEventListener("load", () => {
      img.classList.remove("opacity-0");
      placeholder.remove();
    });
    lb.frame.replaceChildren(placeholder, img);
  } else {
    lb.frame.replaceChildren(img);
  }

  img.src = preview || original;

  if (triedOriginal) img.referrerPolicy = "no-referrer";

  img.addEventListener("error", () => {
    if (!triedOriginal && original) {
      triedOriginal = true;
      img.referrerPolicy = "no-referrer";
      img.src = original;

      return;
    }

    // A smaller copy that did load is still the real car, so keep showing it.
    if (thumbImg.naturalWidth > 0) {
      img.remove();

      return;
    }

    const photo = thumbImg.parentElement;
    const drawing = document.createElement("div");
    drawing.className = "relative aspect-[4/3] w-full self-stretch";

    const fallback = document.createElement("p");
    fallback.className = "text-muted-foreground py-12 text-sm";
    fallback.textContent = "Photo could not be loaded.";

    void (
      photo
        ? standIns().then(({ drawStandIn }) => drawStandIn(photo, drawing, "dialog"))
        : Promise.resolve(false)
    )
      .catch(() => false)
      .then((drawn) => lb.frame.replaceChildren(drawn ? drawing : fallback));
  });

  if (!lb.dialog.open) lb.dialog.showModal();
}

document.addEventListener("click", (event) => {
  const target = event.target;

  if (!(target instanceof Element)) return;

  const trigger = target.closest<HTMLButtonElement>("button[data-yard-photo-trigger]");

  if (trigger) {
    openLightbox(trigger);

    return;
  }

  const titleBtn = target.closest<HTMLButtonElement>("button[data-yard-photo-open]");

  if (!titleBtn || titleBtn.disabled) return;

  const row = titleBtn.closest<HTMLElement>("[data-yard-vehicle-row]");
  const rowTrigger = row?.querySelector<HTMLButtonElement>("button[data-yard-photo-trigger]");

  if (rowTrigger) openLightbox(rowTrigger);
});
