import type { McpResourceDefinition } from "./protocol.ts";

export const MCP_APP_MIME_TYPE = "text/html;profile=mcp-app";

export const MCP_WIDGET_URIS = {
  vehicleResults: "ui://junkyard-index/vehicle-results.html",
  yardDirectory: "ui://junkyard-index/yard-directory.html",
  vinDecode: "ui://junkyard-index/vin-decode.html",
} as const;

const WIDGET_META = {
  ui: {
    prefersBorder: true,
    csp: {
      connectDomains: [],
      resourceDomains: ["https://junkyardindex.com"],
    },
  },
  "openai/widgetPrefersBorder": true,
  "openai/widgetDomain": "https://junkyardindex.com",
  "openai/widgetCSP": {
    connect_domains: [],
    resource_domains: ["https://junkyardindex.com"],
  },
} as const;

export const MCP_RESOURCES: readonly McpResourceDefinition[] = [
  {
    uri: MCP_WIDGET_URIS.vehicleResults,
    name: "salvage-vehicle-results-card",
    title: "Salvage Vehicle Search Results",
    description:
      "Interactive donor vehicle cards showing live salvage yard inventory, row numbers, arrival dates, photos, and Junkyard Index links.",
    mimeType: MCP_APP_MIME_TYPE,
    _meta: WIDGET_META,
  },
  {
    uri: MCP_WIDGET_URIS.yardDirectory,
    name: "salvage-yard-directory-card",
    title: "Salvage Yard Directory & Inventory",
    description:
      "Interactive cards for nearby self-service and full-service salvage yards with live vehicle counts, addresses, and inventory snapshots.",
    mimeType: MCP_APP_MIME_TYPE,
    _meta: WIDGET_META,
  },
  {
    uri: MCP_WIDGET_URIS.vinDecode,
    name: "salvage-vin-decode-card",
    title: "VIN Decode & Donor Match Summary",
    description:
      "Interactive VIN specification breakdown with matching live salvage donor vehicle counts and direct Junkyard Index actions.",
    mimeType: MCP_APP_MIME_TYPE,
    _meta: WIDGET_META,
  },
];

const SHARED_CSS = `
  :root {
    color-scheme: light dark;
    --bg: #ffffff;
    --surface: #f7f7f5;
    --surface-2: #efefeb;
    --ink: #141413;
    --ink-2: #52524e;
    --border: rgba(20, 20, 19, 0.14);
    --accent: #c2410c;
    --accent-ink: #ffffff;
  }
  @media (prefers-color-scheme: dark) {
    :root {
      --bg: #141413;
      --surface: #1e1e1c;
      --surface-2: #282825;
      --ink: #f5f5f3;
      --ink-2: #b4b4ae;
      --border: rgba(245, 245, 243, 0.15);
      --accent: #ea580c;
      --accent-ink: #ffffff;
    }
  }
  * { box-sizing: border-box; }
  body {
    margin: 0;
    padding: 14px;
    font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
    background: var(--bg);
    color: var(--ink);
    font-size: 13px;
    line-height: 1.45;
  }
  .header {
    display: flex;
    flex-wrap: wrap;
    align-items: baseline;
    justify-content: space-between;
    gap: 8px;
    margin-bottom: 12px;
    padding-bottom: 10px;
    border-bottom: 1px solid var(--border);
  }
  .brand { font-size: 11px; font-weight: 700; letter-spacing: 0.06em; text-transform: uppercase; color: var(--accent); }
  .title { margin: 2px 0 0; font-size: 16px; font-weight: 600; }
  .subtitle { margin: 2px 0 0; font-size: 12px; color: var(--ink-2); }
  .grid { display: grid; gap: 10px; }
  .card {
    display: flex;
    gap: 12px;
    padding: 11px;
    border: 1px solid var(--border);
    border-radius: 10px;
    background: var(--surface);
  }
  .thumb {
    width: 84px;
    height: 64px;
    border-radius: 7px;
    object-fit: cover;
    background: var(--surface-2);
    flex-shrink: 0;
  }
  .card-body { min-width: 0; flex: 1; }
  .card-title { font-size: 14px; font-weight: 600; margin: 0 0 3px; }
  .meta { font-size: 12px; color: var(--ink-2); margin: 2px 0; }
  .chips { display: flex; flex-wrap: wrap; gap: 5px; margin-top: 6px; }
  .chip {
    display: inline-block;
    padding: 2px 7px;
    border-radius: 999px;
    font-size: 11px;
    background: var(--surface-2);
    color: var(--ink);
    border: 1px solid var(--border);
  }
  .actions {
    display: flex;
    flex-wrap: wrap;
    gap: 8px;
    margin-top: 12px;
    padding-top: 10px;
    border-top: 1px solid var(--border);
  }
  .card-actions { display: flex; flex-wrap: wrap; gap: 6px; margin-top: 8px; }
  .btn {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    padding: 7px 11px;
    border-radius: 7px;
    font-size: 12px;
    font-weight: 600;
    text-decoration: none;
    border: 1px solid var(--border);
    background: var(--surface);
    color: var(--ink);
    cursor: pointer;
  }
  .btn-primary { background: var(--accent); border-color: var(--accent); color: var(--accent-ink); }
  .btn-sm { padding: 4px 8px; font-size: 11px; }
  .specs {
    display: grid;
    grid-template-columns: repeat(auto-fill, minmax(130px, 1fr));
    gap: 8px;
    margin: 10px 0;
  }
  .spec {
    padding: 8px 10px;
    border: 1px solid var(--border);
    border-radius: 8px;
    background: var(--surface);
  }
  .spec-label { font-size: 10px; text-transform: uppercase; letter-spacing: 0.05em; color: var(--ink-2); }
  .spec-value { font-size: 13px; font-weight: 600; margin-top: 2px; }
  .empty {
    padding: 16px;
    border: 1px dashed var(--border);
    border-radius: 10px;
    background: var(--surface);
  }
  .muted { color: var(--ink-2); font-size: 12px; }
`;

const SHARED_BRIDGE_JS = `
  function openHref(href) {
    if (!href) return;
    try {
      if (window.openai && typeof window.openai.openExternal === "function") {
        window.openai.openExternal({ href: href });
        return;
      }
      if (window.parent && window.parent !== window) {
        window.parent.postMessage({ jsonrpc: "2.0", id: Date.now(), method: "ui/open-link", params: { url: href } }, "*");
      }
    } catch (_) {}
    window.open(href, "_blank", "noopener,noreferrer");
  }

  function el(tag, className, text) {
    var node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined && text !== null) node.textContent = String(text);
    return node;
  }

  function linkBtn(label, href, primary, small) {
    var a = el("a", "btn" + (primary ? " btn-primary" : "") + (small ? " btn-sm" : ""), label);
    a.href = href;
    a.target = "_blank";
    a.rel = "noopener noreferrer";
    a.addEventListener("click", function (ev) {
      if (window.openai && typeof window.openai.openExternal === "function") {
        ev.preventDefault();
        openHref(href);
      }
    });
    return a;
  }

  function bootWidget(render) {
    var rendered = false;
    function apply(data) {
      if (!data || typeof data !== "object") return;
      rendered = true;
      render(data);
    }
    if (window.openai && window.openai.toolOutput) {
      apply(window.openai.toolOutput);
    }
    window.addEventListener("openai:set_globals", function (ev) {
      var globals = ev && ev.detail && ev.detail.globals;
      if (globals && globals.toolOutput) apply(globals.toolOutput);
    });
    window.addEventListener("message", function (ev) {
      var msg = ev && ev.data;
      if (!msg || typeof msg !== "object") return;
      if (msg.method === "ui/notifications/tool-result" && msg.params) {
        apply(msg.params.structuredContent || msg.params);
      }
    });
    try {
      if (window.parent && window.parent !== window) {
        window.parent.postMessage({
          jsonrpc: "2.0",
          id: 1,
          method: "ui/initialize",
          params: {
            appInfo: { name: "junkyard-index-widget", version: "1.0.0" },
            appCapabilities: {},
            protocolVersion: "2026-01-26"
          }
        }, "*");
      }
    } catch (_) {}
    if (!rendered) {
      var root = document.getElementById("root");
      if (root) root.appendChild(el("p", "muted", "Loading Junkyard Index live inventory..."));
    }
  }
`;

function wrapWidgetHtml(title: string, renderScript: string): string {
  return (
    "<!doctype html>" +
    '<html lang="en">' +
    "<head>" +
    '<meta charset="utf-8" />' +
    '<meta name="viewport" content="width=device-width, initial-scale=1" />' +
    `<title>${title}</title>` +
    `<style>${SHARED_CSS}</style>` +
    "</head>" +
    "<body>" +
    '<div id="root"></div>' +
    `<script>${SHARED_BRIDGE_JS}\n${renderScript}</script>` +
    "</body>" +
    "</html>"
  );
}

const VEHICLE_RESULTS_HTML = wrapWidgetHtml(
  "Junkyard Index Salvage Vehicle Matches",
  `
  bootWidget(function (data) {
    var root = document.getElementById("root");
    root.textContent = "";

    var header = el("div", "header");
    var left = el("div");
    left.appendChild(el("div", "brand", "Junkyard Index"));
    left.appendChild(el("h1", "title", data.summaryTitle || "Live Salvage Donor Vehicles"));
    var subtitleText = (data.totalMatches || 0) + " live donor " + ((data.totalMatches || 0) === 1 ? "vehicle" : "vehicles");
    if (data.locationLabel) subtitleText += " near " + data.locationLabel;
    left.appendChild(el("p", "subtitle", subtitleText));
    header.appendChild(left);
    root.appendChild(header);

    var vehicles = Array.isArray(data.vehicles) ? data.vehicles : [];
    if (vehicles.length === 0) {
      var empty = el("div", "empty");
      empty.appendChild(el("p", "card-title", "No matching donor vehicles in stock right now"));
      empty.appendChild(el("p", "meta", "Set an arrival alert to hear when a match lands at a yard, post a part pull request, or check shipped OEM parts on eBay Motors."));
      root.appendChild(empty);
    } else {
      var grid = el("div", "grid");
      vehicles.forEach(function (v) {
        var card = el("article", "card");
        if (v.photoUrl) {
          var img = document.createElement("img");
          img.className = "thumb";
          img.src = v.photoUrl;
          img.alt = v.title || "Salvage vehicle";
          img.loading = "lazy";
          card.appendChild(img);
        }
        var body = el("div", "card-body");
        body.appendChild(el("h2", "card-title", v.title || [v.year, v.make, v.model].filter(Boolean).join(" ")));
        var yardLine = [v.yardName, [v.city, v.state].filter(Boolean).join(", ")].filter(Boolean).join(" - ");
        if (typeof v.distanceMiles === "number") yardLine += " (" + v.distanceMiles + " mi)";
        body.appendChild(el("p", "meta", yardLine));

        var chips = el("div", "chips");
        if (v.row) chips.appendChild(el("span", "chip", "Row " + v.row));
        if (v.arrivalDate) chips.appendChild(el("span", "chip", "Arrived " + v.arrivalDate));
        if (v.color) chips.appendChild(el("span", "chip", v.color));
        if (v.engine) chips.appendChild(el("span", "chip", v.engine));
        if (v.transmission) chips.appendChild(el("span", "chip", v.transmission));
        if (chips.childNodes.length > 0) body.appendChild(chips);

        var cardActions = el("div", "card-actions");
        if (v.yardUrl) cardActions.appendChild(linkBtn("View Yard", v.yardUrl, false, true));
        if (v.searchUrl) cardActions.appendChild(linkBtn("View on Junkyard Index", v.searchUrl, true, true));
        body.appendChild(cardActions);

        card.appendChild(body);
        grid.appendChild(card);
      });
      root.appendChild(grid);
    }

    var links = data.links || {};
    var actions = el("div", "actions");
    if (links.searchUrl) actions.appendChild(linkBtn("View on Junkyard Index", links.searchUrl, true, false));
    if (links.arrivalAlertUrl) actions.appendChild(linkBtn("Set Arrival Alert (7-day free trial)", links.arrivalAlertUrl, false, false));
    if (links.partBountyUrl) actions.appendChild(linkBtn("Post a Part Bounty", links.partBountyUrl, false, false));
    if (links.ebayFallbackUrl) actions.appendChild(linkBtn("Search eBay Motors Parts", links.ebayFallbackUrl, false, false));
    if (actions.childNodes.length > 0) root.appendChild(actions);
  });
`,
);

const YARD_DIRECTORY_HTML = wrapWidgetHtml(
  "Junkyard Index Salvage Yards",
  `
  bootWidget(function (data) {
    var root = document.getElementById("root");
    root.textContent = "";

    var header = el("div", "header");
    var left = el("div");
    left.appendChild(el("div", "brand", "Junkyard Index"));
    left.appendChild(el("h1", "title", data.summaryTitle || (data.yard ? data.yard.name : "Nearby Salvage Yards")));
    if (data.subtitle) left.appendChild(el("p", "subtitle", data.subtitle));
    header.appendChild(left);
    root.appendChild(header);

    var yards = Array.isArray(data.yards) ? data.yards : [];
    var vehicles = Array.isArray(data.vehicles) ? data.vehicles : [];

    if (yards.length > 0) {
      var grid = el("div", "grid");
      yards.forEach(function (y) {
        var card = el("article", "card");
        var body = el("div", "card-body");
        body.appendChild(el("h2", "card-title", y.name));
        var loc = [y.address, [y.city, y.state].filter(Boolean).join(", "), y.postalCode].filter(Boolean).join(", ");
        body.appendChild(el("p", "meta", loc));
        var chips = el("div", "chips");
        chips.appendChild(el("span", "chip", (y.vehicleCount || 0) + " vehicles"));
        if (typeof y.distanceMiles === "number") chips.appendChild(el("span", "chip", y.distanceMiles + " mi"));
        if (y.chainName) chips.appendChild(el("span", "chip", y.chainName));
        if (y.service) chips.appendChild(el("span", "chip", y.service));
        body.appendChild(chips);
        var cardActions = el("div", "card-actions");
        if (y.yardUrl) cardActions.appendChild(linkBtn("Browse Inventory", y.yardUrl, true, true));
        if (y.mapsUrl) cardActions.appendChild(linkBtn("Directions", y.mapsUrl, false, true));
        body.appendChild(cardActions);
        card.appendChild(body);
        grid.appendChild(card);
      });
      root.appendChild(grid);
    } else if (data.yard) {
      var info = el("div", "specs");
      info.appendChild(specBox("Location", [data.yard.city, data.yard.state].filter(Boolean).join(", ")));
      info.appendChild(specBox("Vehicles in Yard", String(data.yard.totalVehicles || 0)));
      if (data.yard.service) info.appendChild(specBox("Yard Type", data.yard.service));
      if (data.yard.phone) info.appendChild(specBox("Phone", data.yard.phone));
      root.appendChild(info);

      if (vehicles.length > 0) {
        var vGrid = el("div", "grid");
        vehicles.forEach(function (v) {
          var card = el("article", "card");
          if (v.photoUrl) {
            var img = document.createElement("img");
            img.className = "thumb";
            img.src = v.photoUrl;
            img.alt = v.title || "Salvage vehicle";
            img.loading = "lazy";
            card.appendChild(img);
          }
          var body = el("div", "card-body");
          body.appendChild(el("h2", "card-title", v.title));
          var chips = el("div", "chips");
          if (v.row) chips.appendChild(el("span", "chip", "Row " + v.row));
          if (v.arrivalDate) chips.appendChild(el("span", "chip", "Arrived " + v.arrivalDate));
          if (v.color) chips.appendChild(el("span", "chip", v.color));
          if (v.engine) chips.appendChild(el("span", "chip", v.engine));
          body.appendChild(chips);
          card.appendChild(body);
          vGrid.appendChild(card);
        });
        root.appendChild(vGrid);
      } else {
        var emptyYard = el("div", "empty");
        emptyYard.appendChild(el("p", "meta", "No matching vehicles found at this yard right now."));
        root.appendChild(emptyYard);
      }
    } else {
      var empty = el("div", "empty");
      empty.appendChild(el("p", "meta", "No matching salvage yards found for that area."));
      root.appendChild(empty);
    }

    var links = data.links || {};
    var actions = el("div", "actions");
    if (links.yardUrl) actions.appendChild(linkBtn("View Full Yard on Junkyard Index", links.yardUrl, true, false));
    if (links.searchUrl) actions.appendChild(linkBtn("View on Junkyard Index", links.searchUrl, !links.yardUrl, false));
    if (links.arrivalAlertUrl) actions.appendChild(linkBtn("Set Arrival Alert (7-day free trial)", links.arrivalAlertUrl, false, false));
    if (links.partBountyUrl) actions.appendChild(linkBtn("Post a Part Bounty", links.partBountyUrl, false, false));
    if (actions.childNodes.length > 0) root.appendChild(actions);

    function specBox(label, val) {
      var box = el("div", "spec");
      box.appendChild(el("div", "spec-label", label));
      box.appendChild(el("div", "spec-value", val));
      return box;
    }
  });
`,
);

const VIN_DECODE_HTML = wrapWidgetHtml(
  "Junkyard Index VIN Decode",
  `
  bootWidget(function (data) {
    var root = document.getElementById("root");
    root.textContent = "";

    var decoded = data.decoded || {};
    var header = el("div", "header");
    var left = el("div");
    left.appendChild(el("div", "brand", "Junkyard Index VIN Decode"));
    left.appendChild(el("h1", "title", [decoded.year, decoded.make, decoded.model, decoded.trim].filter(Boolean).join(" ") || data.vin || "VIN Decode"));
    left.appendChild(el("p", "subtitle", "VIN " + (decoded.vin || data.vin || "") + " - " + (data.liveDonorCount || 0) + " matching live donor vehicles"));
    header.appendChild(left);
    root.appendChild(header);

    var specs = el("div", "specs");
    [
      ["Year", decoded.year],
      ["Make", decoded.make],
      ["Model", decoded.model],
      ["Trim", decoded.trim],
      ["Drivetrain", decoded.driveType],
      ["Engine", decoded.engine],
      ["Transmission", decoded.transmission],
      ["Body", decoded.bodyClass],
      ["Fuel", decoded.fuelType]
    ].forEach(function (pair) {
      if (!pair[1]) return;
      var box = el("div", "spec");
      box.appendChild(el("div", "spec-label", pair[0]));
      box.appendChild(el("div", "spec-value", pair[1]));
      specs.appendChild(box);
    });
    root.appendChild(specs);

    var samples = Array.isArray(data.sampleDonors) ? data.sampleDonors : [];
    if (samples.length > 0) {
      var grid = el("div", "grid");
      samples.forEach(function (v) {
        var card = el("article", "card");
        var body = el("div", "card-body");
        body.appendChild(el("h2", "card-title", v.title));
        var meta = [v.yardName, [v.city, v.state].filter(Boolean).join(", ")].filter(Boolean).join(" - ");
        if (typeof v.distanceMiles === "number") meta += " (" + v.distanceMiles + " mi)";
        body.appendChild(el("p", "meta", meta));
        var cardActions = el("div", "card-actions");
        if (v.yardUrl) cardActions.appendChild(linkBtn("View Yard", v.yardUrl, false, true));
        body.appendChild(cardActions);
        card.appendChild(body);
        grid.appendChild(card);
      });
      root.appendChild(grid);
    }

    var links = data.links || {};
    var actions = el("div", "actions");
    if (links.searchUrl) actions.appendChild(linkBtn("View Matching Donors on Junkyard Index", links.searchUrl, true, false));
    if (links.arrivalAlertUrl) actions.appendChild(linkBtn("Set Arrival Alert (7-day free trial)", links.arrivalAlertUrl, false, false));
    if (links.partBountyUrl) actions.appendChild(linkBtn("Post a Part Bounty", links.partBountyUrl, false, false));
    if (links.ebayFallbackUrl) actions.appendChild(linkBtn("Search eBay Motors Parts", links.ebayFallbackUrl, false, false));
    if (actions.childNodes.length > 0) root.appendChild(actions);
  });
`,
);

export function readMcpWidgetResource(uri: string): {
  readonly uri: string;
  readonly mimeType: string;
  readonly text: string;
  readonly _meta: typeof WIDGET_META;
} | null {
  if (uri === MCP_WIDGET_URIS.vehicleResults) {
    return {
      uri,
      mimeType: MCP_APP_MIME_TYPE,
      text: VEHICLE_RESULTS_HTML,
      _meta: WIDGET_META,
    };
  }

  if (uri === MCP_WIDGET_URIS.yardDirectory) {
    return {
      uri,
      mimeType: MCP_APP_MIME_TYPE,
      text: YARD_DIRECTORY_HTML,
      _meta: WIDGET_META,
    };
  }

  if (uri === MCP_WIDGET_URIS.vinDecode) {
    return {
      uri,
      mimeType: MCP_APP_MIME_TYPE,
      text: VIN_DECODE_HTML,
      _meta: WIDGET_META,
    };
  }

  return null;
}
