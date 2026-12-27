import { bodyNamed, loadArt } from "./load-art.ts";
import { picture, type StandInCar, type StandInSize } from "./picture.ts";

/** Reads the car VehicleRow wrote on its photo. */
function carOn(photo: HTMLElement): StandInCar | null {
  const { car, drawing, body, color, yard, state, arrival } = photo.dataset;

  if (!car || !drawing) return null;

  return {
    id: car,
    drawing,
    body: bodyNamed(body),
    color: color ?? null,
    yard: yard ?? "",
    state: state ?? "",
    arrival: arrival ?? null,
  };
}

/** Fetches the drawing for a photo that is failing, ahead of needing it. */
export async function loadStandIn(photo: HTMLElement): Promise<boolean> {
  const car = carOn(photo);

  return car !== null && loadArt(car.drawing);
}

/** Fills `target` with the drawing for a photo. Returns false when there is none to show. */
export async function drawStandIn(
  photo: HTMLElement,
  target: HTMLElement,
  size: StandInSize,
): Promise<boolean> {
  const car = carOn(photo);

  if (car === null || !(await loadArt(car.drawing))) return false;

  const { label, markup } = picture(car, size);
  const tile = document.createElement("span");
  tile.className = "si-tile";
  tile.setAttribute("role", "img");
  tile.setAttribute("aria-label", label);
  tile.innerHTML = markup;
  target.replaceChildren(tile);

  if (size === "dialog") {
    const note = document.createElement("span");
    note.className = "si-label";
    note.setAttribute("aria-hidden", "true");
    note.textContent = "No photo from the yard";
    target.append(note);
  }

  return true;
}
