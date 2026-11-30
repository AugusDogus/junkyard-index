import { AppRouterContext } from "next/dist/shared/lib/app-router-context.shared-runtime";
import { createRoot } from "react-dom/client";
import { YardDirectory } from "~/components/home/YardDirectory";
import type { MapYard } from "~/components/home/yard-map-data";

const router = {
  back() {},
  forward() {},
  refresh() {},
  hmrRefresh() {},
  push() {},
  replace() {},
  async prefetch() {},
};

// A yard with every link: its page, website, both map links and a phone.
const yards: MapYard[] = [
  {
    source: "row52",
    code: "1",
    name: "AA Auto Salvage",
    city: "De Funiak Springs",
    state: "FL",
    lat: 30.7,
    lng: -86.1,
    vehicleCount: 350,
    address: "123 Main St",
    phone: "850-555-0100",
    email: null,
    path: { href: "/junkyards/florida/aa-auto-salvage" },
    website: { href: "https://example.com", kind: "yard" },
  },
];

const root = document.querySelector("#root");
if (root)
  createRoot(root).render(
    <AppRouterContext.Provider value={router}>
      {/* The directory's frame on the map page, inside the page gutter. */}
      <div className="mx-4 flex border">
        <YardDirectory yards={yards} selected={null} onSelect={() => {}} />
      </div>
    </AppRouterContext.Provider>,
  );
