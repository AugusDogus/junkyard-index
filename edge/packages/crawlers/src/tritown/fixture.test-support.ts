import { TRITOWN_ORIGIN } from "./yard.ts";

export function directory(nonce: string) {
  return `<html><body>865 Milton Grove Rd, Mount Joy, PA 17552 (717) 409-5279
  The list below represents the most up to date inventory at our location in Mount Joy.
  <select name="make"><option value="1">Chevrolet</option></select>
  <select id="wpcm-sort"><option value="power_kw-asc">Year</option></select>
  <input id="wpcm-listings-nonce" value="${nonce}">
  <script>var wpcm = {"ajax_url_get_vehicles":"https://tritownautosalvage.com/?wpcm-ajax=get_vehicle_results"};</script></body></html>`;
}

export const vin = (id: number) => "2CNALBEW8A" + String(id).padStart(7, "0");

export function pageBody(page: number, last: number) {
  const cards = Array.from({ length: 5 }, (_, index) => {
    const id = (page - 1) * 5 + index + 1;

    return `<li class="wpcm-listings-item"><a href="${TRITOWN_ORIGIN}/vehicle/donor-${id}/"><h3>${id === 1 ? "2010 Unknown" : "2010 Chevy Equinox"}</h3><p>Row 2A Vin# ${vin(id)}</p></a></li>`;
  });

  const links = [`<span class="current">${page}</span>`];

  if (page > 1) links.push('<a class="prev" data-page="prev">Previous</a>');

  if (page < last)
    links.push(`<a data-page="${last}">${last}</a><a class="next" data-page="next">Next</a>`);

  return JSON.stringify({ listings: cards.join(""), pagination: links.join("") });
}
