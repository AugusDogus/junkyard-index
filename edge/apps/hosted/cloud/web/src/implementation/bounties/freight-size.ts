/**
 * Whether a part name asks for something that is often too big for a parcel. FedEx Ground stops at 150 lb
 * or 165 inches of length plus girth. Most names that mention a big part mean a small one ("door handle"),
 * so an unknown word after the big part counts as small. Missing a big part is better than a wrong note.
 */

/** Everything after these only describes the part: "bumper with fog lights", "bed from a long box". */
const DESCRIPTION =
  /\b(?:with|w|without|no|including|incl|for|from|off|of|on|in|inside|to|under|behind|must|that|con|sin|en|de|del|para)\b|\(/u;

/** What the part belongs to. In "motor for window" and "motor de arranque" that makes it a small one. */
const BELONGS_TO = /\b(inside|under|for|de|del|para)\b(.*)/u;

const LARGE =
  /\b(?:(?:pickup|truck|cargo|long|short) box|bed ?sides?|beds?|hoods?|engine block|long block|short block|engines?|tran?smissions?|tranny|transaxle|(?:bumper covers?|bumpers?)|tail ?gates?|lift ?gates?|trunk lid|deck ?lid|quarter panels?|fenders?|fascias?|transfer case|(?:axle|solid|complete) (?:assembly|axle)|axle housing|rear end|frame (?:rails?|sections?)|sub ?frame|camper shell|(?:truck|bed) topper|doors?|cofre|capo|puertas?|tran?smision|caja de (?:velocidades|cambios|transmision|transferencia|pickup|troca)|batea|defensas?|parachoques|facias?|salpicaderas?|guardafangos?|eje (?:trasero|completo)|tapa de (?:la )?cajuela)\b/gu;

/** Large only when nothing else names them: a "wiper motor" and a "seat frame" are small. */
const LARGE_ALONE =
  /\b(?:motors?|frames?|chassis|chasis|cab|cabina|roof|hatch|axles?|(?:front|rear|nose) clip)\b/gu;

const QUALIFIERS = new Set(
  (
    "a an the and or whole entire complete full bare assembly assy unit set pair both x qty " +
    "left right lh rh l r front rear back driver drivers passenger passengers side upper lower inner outer " +
    "truck pickup car sedan coupe suv van wagon crew extended regular double " +
    "steel aluminum fiberglass carbon fiber chrome painted primed oem factory stock original used good " +
    "black white silver gray grey red blue green gold tan brown beige orange yellow maroon " +
    "gas diesel automatic auto manual turbo hybrid speed liter litre cylinder cyl ls hemi ft foot feet inch shell only needed wanted please my " +
    "mi el la los las un una y completo completa delantero delantera delanteras trasero trasera traseras izquierdo izquierda " +
    "derecho derecha lado chofer conductor pasajero usado usada automatica automatico estandar original negro negra blanco blanca rojo roja gris azul"
  ).split(" "),
);

/** Before the big part, these make it a small one: "fuel door", "wiring harness engine", "handle, door". */
const SMALL = new Set(
  (
    "fuel gas filler glove glovebox console battery vent blend ashtray handle handles latch mount mounts " +
    "harness wiring light lights lamp clip clips hinge hinges seal switch cable sensor motor glass trim panel " +
    "strut struts shock bracket brackets bolt bolts screw screws gasket belt hose pump computer module ecu key " +
    "lock window mirror weatherstrip speaker emblem badge decal liner mat pan filter regulator actuator toy model " +
    "cover insulation wiper sunroof license headlight headlights headlamp charge charging fuse heater armrest starter reflector tow plug plugs speakers switches knob camera alternator scoop downs " +
    "manija jaladera chapa cerradura bisagra bisagras espejo vidrio ventana elevador soporte amortiguador faro foco " +
    "calavera luz moldura empaque bomba arnes arranque marcha manguera polea computadora"
  ).split(" "),
);

/** A half shaft goes in a parcel. A whole axle does not. */
const HALF_SHAFT =
  /\b(?:cv|half|stub|shaft|left|right|driver|drivers|passenger|passengers|lh|rh)\b/u;

/** Lower case, without accents. */
const plain = (text: string) => text.normalize("NFD").replace(/\p{M}/gu, "").toLowerCase();

const wordsOf = (text: string) =>
  plain(text)
    .split(/[^a-z0-9]+/u)
    .filter(Boolean);

/** The vehicle is what the form asks for, so "hood Tacoma" is not mistaken for a small part. */
export function isFreightSizePart(partName: string, vehicle = ""): boolean {
  const vehicleWords = new Set(wordsOf(vehicle));

  const describes = (word: string) =>
    QUALIFIERS.has(word) || vehicleWords.has(word) || /\d/u.test(word);

  const text = plain(partName)
    .replace(/['’]/gu, "")
    .replace(/&|\+/gu, " and ")
    .replace(/[^a-z0-9(,]+/gu, " ")
    .replace(/\bpick up\b/gu, "pickup")
    .replace(/\b(?:set|pair) of\b/gu, " ")
    // The rubber stops a hood or door closes on.
    .replace(/\b(?:hood|door) bumpers?\b/gu, "stopper")
    // "4 door" is a body style.
    .replace(/\b(?:[2-5]|two|three|four|five) ?door\b/gu, " ");

  const marked = text.replace(LARGE, " # ").replace(LARGE_ALONE, " ? ");
  const name = marked.split(DESCRIPTION)[0];

  if (!name) return false;

  if (/\baxles?\b/u.test(text) && HALF_SHAFT.test(text)) return false;

  const words = name.replace(/,/gu, " , ").split(" ").filter(Boolean);

  const last = Math.max(words.lastIndexOf("#"), words.lastIndexOf("?"));

  if (last === -1) return false;

  const [, link = "", owner = ""] = BELONGS_TO.exec(marked) ?? [];
  const owners = wordsOf(owner);
  // "Hood for my old truck" is still a hood. A motor, or anything in Spanish, may be named by its owner.
  const byOwner = words[last] === "?" || ["de", "del", "para"].includes(link);

  if (owners.some((word) => SMALL.has(word)) || (byOwner && !owners.every(describes))) return false;

  const before = words.slice(0, last);
  // In "actuator, door" and "wiper motor", what comes first is the part.
  const strict = words[last] === "?" ? before : before.slice(0, before.lastIndexOf(",") + 1);

  const isLarge = (word: string) =>
    word === "," || (words[last] === "#" && (word === "#" || word === "?"));

  return (
    words.slice(last + 1).every((word) => word === "," || describes(word)) &&
    strict.every((word) => isLarge(word) || describes(word)) &&
    !before.some((word) => SMALL.has(word))
  );
}
