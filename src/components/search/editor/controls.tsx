"use client";

import { useHiddenSources } from "~/components/HiddenSourcesContext";
import { HiddenSources } from "~/lib/hidden-source";
import { YardService } from "~/lib/yard-service";
import { YardTypeFilter } from "~/components/search/FilterFields";
import { useId, useState, useContext } from "react";
import { ChevronDown, Plus, X } from "lucide-react";
import { Button } from "~/components/ui/button";
import { Input } from "~/components/ui/input";
import { Field, FieldLabel } from "~/components/ui/field";
import {
  Select,
  SelectContent,
  SelectGroup,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "~/components/ui/select";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "~/components/ui/dropdown-menu";
import { SEARCHABLE_VEHICLE_YEAR_RANGE } from "~/lib/saved-search-filters";
import type { SearchCriteria } from "~/lib/search-criteria";
import type { Draft } from "~/lib/saved-search-draft";
import { EditorPortal } from "./EditorPortal";
import { useFilterSuggestions } from "./FilterSuggestions";
import { SEARCH_SORT_OPTIONS } from "~/components/search/search-routing";
import { SuggestedValue } from "./SuggestedValue";

export function NameField({
  draft,
  onChange,
}: {
  draft: Draft;
  onChange: (draft: Draft) => void;
}) {
  const id = useId();
  return (
    <label className="se-field" htmlFor={id}>
      Search name
      <Input
        id={id}
        value={draft.name}
        maxLength={100}
        onChange={(e) => onChange({ ...draft, name: e.target.value })}
      />
    </label>
  );
}

const FILTERS = [
  "yearRange",
  "makes",
  "colors",
  "states",
  "salvageYards",
  "sources",
  "yardTypes",
] as const;
type FilterKey = (typeof FILTERS)[number];
const LABELS: Record<FilterKey, string> = {
  yearRange: "Year",
  makes: "Make",
  colors: "Color",
  states: "State",
  salvageYards: "Salvage yard",
  sources: "Inventory sources",
  yardTypes: "Yard type",
};
const SOURCES = [
  ["hawaiiparts", "Hawaii Parts"],
  ["modernmuscle", "Modern Muscle Salvage"],
  ["carsandparts", "CarsAndPartsHub"],
  ["spartan", "Spartan Auto"],
  ["oemgarage", "oeM Garage"],
  ["hagerman", "Hagerman"],
  ["kandr", "K&R Truck Parts"],
  ["jimsimport", "Jim's Import Auto Salvage"],
  ["lonestarimports", "Lonestar Imports"],
  ["alshned", "Alshned Auto Parts"],
  ["hollanderstores", "Hollander Stores"],
  ["cstruck", "C&S Truck Sales & Salvage"],
  ["heavytruckparts", "HeavyTruckParts.net"],
  ["byot", "BYOT Auto Parts"],
  ["vinplus", "VinPlus app yards"],
  ["allied", "Allied Auto Wrecking"],
  ["urgiis", "Independent URG yards"],
  ["harrys", "Harry's U-Pull It"],
  ["budget", "Budget U Pull It"],
  ["ipullupullca", "iPull-uPull Canada"],
  ["standardupic", "Standard Auto Wreckers"],
  ["weller", "Weller Self Serve"],
  ["picknpullsa", "Pick-N-Pull San Antonio"],
  ["route34", "Route 34 U-PULL-M"],
  ["cfpickandpay", "Central Florida Pick & Pay"],
  ["jandj", "J & J Auto Wrecking"],
  ["ewepullet", "Nordstrom's Ewe Pullet"],
  ["luckyselfserve", "Lucky's Self Serve"],
  ["lomoca", "Lomoca Heavy Truck Parts"],
  ["jacksused", "Jack's Used Auto Parts"],
  ["acepickapart", "Ace Pick-A-Part"],
  ["pyp", "Pick Your Part"],
  ["pullapart", "Pull-A-Part"],
  ["upullitne", "U Pull-It (NE/IA)"],
  ["upullitdavie", "U Pull It Davie"],
  ["gopullit", "GO Pull-It"],
  ["pullnsave", "Pull-N-Save"],
  ["tearapart", "Tear-A-Part"],
  ["wrenchapart", "Wrench-A-Part"],
  ["upullrparts", "U Pull R Parts"],
  ["ipullupull", "iPull-uPull"],
  ["upullitwa", "Washington U-Pull-It"],
  ["partsgalore", "Parts Galore"],
  ["rtp", "RTP Pick-A-Part"],
  ["nvpap", "Nevada Pic-A-Part"],
  ["pontiac", "U-Pull and Save Pontiac"],
  ["chesterfield", "Chesterfield Auto Parts"],
  ["utpap", "Utah Pic-A-Part"],
  ["tritown", "Tri Town Auto Salvage"],
  ["whitebradstreet", "White & Bradstreet"],
  ["midway", "Midway U Pull"],
  ["rightway", "Rightway Auto Recycling"],
  ["ddauto", "DD Auto & Salvage"],
  ["rivervalley", "River Valley Truck Parts"],
  ["fenix", "Fenix U-Pull"],
  ["importapart", "Importapart"],
  ["bigtruckpage", "BigTruckPage"],
  ["speedys", "Speedy's Transmission"],
  ["sandw", "S&W Automotive Parts"],
  ["denton", "Denton Auto Parts"],
  ["beavers", "Beaver's Car Salvage"],
  ["indianriver", "Indian River U-Pull-It"],
  ["scotts", "Scott's Used Parts"],
  ["oem", "OEM Auto Recyclers"],
  ["army", "Army's Auto Wrecking"],
  ["idipull", "Idaho Falls I-Pull"],
  ["bigd", "Big D Pick & Pull"],
  ["pullsavewa", "Pull & Save Washington"],
  ["littleton", "Littleton U-Pull-It"],
  ["michigantruck", "Michigan Truck Parts"],
  ["joliet", "Joliet U-Pull-It"],
  ["alln1", "All-N-1 U Pull"],
  ["grandpajohns", "Grandpa John’s Pick & Pull"],
  ["pickers", "Pickers Texarkana"],
  ["pipes", "Pipes U-Pull-It"],
  ["uwrench", "Tri-State U-Wrench & Save"],
  ["millerstown", "Millerstown Pic-A-Part"],
  ["pickapartva", "Pick-A-Part Virginia"],
  ["mccauley", "McCauley's Auto"],
  ["rustyhook", "Rusty Hook Auto Salvage"],
  ["aviation", "Aviation Auto Salvage"],
  ["chaz", "Chaz's Used Auto Parts & Towing"],
  ["citymotors", "City Motors"],
  ["awap", "Alabama Wholesale Auto Parts"],
  ["clearsalvage", "Clear Salvage"],
  ["aplus", "A Plus Auto"],
  ["central", "Central Auto Liquidators"],
  ["northwest", "Northwest Auto Parts"],
  ["coutu", "Truck Country"],
  ["kodak", "Kodak Auto"],
  ["six03", "603 Auto Salvage"],
  ["rohner", "Rohner's Auto Parts"],
  ["pratt", "Pratt's Auto Salvage"],
  ["cars4parts", "Cars 4 Parts"],
  ["meeks", "Meeks Pic-N-Pull"],
  ["brandywine", "Brandywine U-Pull-It"],
  ["rmmdtp", "Rocky Mountain Medium Duty Truck Parts"],
  ["aero", "Aero Auto Parts"],
  ["vanderhaags", "Vander Haag’s"],
  ["row52", "Row52 / Pick-n-Pull"],
  ["autorecycler", "AutoRecycler.io"],
] as const;
function filterSummary(
  key: FilterKey,
  value: SearchCriteria,
  hidden: HiddenSources,
) {
  if (key === "yardTypes")
    return (
      value.yardTypes.map((kind) => YardService.label({ kind })).join(", ") ||
      "All yards"
    );
  return key === "yearRange"
    ? `${value.yearRange[0]}–${value.yearRange[1]}`
    : key === "sources"
      ? value.sources.length
        ? `${HiddenSources.shown(hidden, value.sources).length} selected`
        : "All sources"
      : value[key].join(", ") || "Any";
}

export function FilterEditor({
  value,
  onChange,
}: {
  value: SearchCriteria;
  onChange: (value: SearchCriteria) => void;
}) {
  const container = useContext(EditorPortal);
  const yardTypeId = useId();
  const suggestions = useFilterSuggestions();
  const hidden = useHiddenSources();
  const shownSources = HiddenSources.shown(hidden, value.sources);
  // The sources the picker offers: every one but hidden sources.
  const offeredSources = SOURCES.filter(
    ([source]) => !HiddenSources.has(hidden, source),
  );
  const choices = {
    makes: suggestions.make,
    colors: suggestions.color,
    states: suggestions.state,
    salvageYards: suggestions.yard,
  };
  const [visible, setVisible] = useState<FilterKey[]>(() =>
    FILTERS.filter((key) =>
      key === "yearRange"
        ? value.yearRange[0] !== SEARCHABLE_VEHICLE_YEAR_RANGE.min ||
          value.yearRange[1] !== SEARCHABLE_VEHICLE_YEAR_RANGE.max
        : value[key].length > 0,
    ),
  );
  const [editing, setEditing] = useState<FilterKey | null>(null);
  const [adding, setAdding] = useState(false);
  const addValue = (
    key: "makes" | "colors" | "states" | "salvageYards",
    text: string,
  ) => {
    const clean = text.trim();
    if (
      clean &&
      !value[key].some((item) => item.toLowerCase() === clean.toLowerCase())
    )
      onChange({ ...value, [key]: [...value[key], clean] });
  };
  return (
    <div className="se-stack">
      {visible.map((key) => (
        <div key={key} className="se-filter">
          <div className="se-filter-heading">
            <button
              type="button"
              aria-expanded={editing === key}
              className="se-filter-summary"
              onClick={() => {
                setEditing(editing === key ? null : key);
              }}
            >
              <span>{LABELS[key]}</span>
              <span>{filterSummary(key, value, hidden)}</span>
              <ChevronDown size={14} />
            </button>
            <button
              type="button"
              className="se-icon"
              aria-label={`Remove ${LABELS[key]} filter`}
              onClick={() => {
                setVisible(visible.filter((item) => item !== key));
                onChange({
                  ...value,
                  [key]:
                    key === "yearRange"
                      ? [
                          SEARCHABLE_VEHICLE_YEAR_RANGE.min,
                          SEARCHABLE_VEHICLE_YEAR_RANGE.max,
                        ]
                      : [],
                });
              }}
            >
              <X size={14} />
            </button>
          </div>
          {editing === key && (
            <div className="se-filter-body">
              {key === "yearRange" ? (
                <div className="se-pair">
                  <label className="se-field">
                    From year
                    <Input
                      type="number"
                      min={1886}
                      max={SEARCHABLE_VEHICLE_YEAR_RANGE.max}
                      value={value.yearRange[0]}
                      onChange={(e) =>
                        onChange({
                          ...value,
                          yearRange: [
                            Number(e.target.value),
                            value.yearRange[1],
                          ],
                        })
                      }
                    />
                  </label>
                  <label className="se-field">
                    Through year
                    <Input
                      type="number"
                      min={1886}
                      max={SEARCHABLE_VEHICLE_YEAR_RANGE.max}
                      value={value.yearRange[1]}
                      onChange={(e) =>
                        onChange({
                          ...value,
                          yearRange: [
                            value.yearRange[0],
                            Number(e.target.value),
                          ],
                        })
                      }
                    />
                  </label>
                </div>
              ) : key === "yardTypes" ? (
                <YardTypeFilter
                  idPrefix={yardTypeId}
                  yardTypes={value.yardTypes}
                  onYardTypesChange={(yardTypes) =>
                    onChange({ ...value, yardTypes })
                  }
                />
              ) : key === "sources" ? (
                <div className="se-choice-list">
                  {offeredSources.map(([source, label]) => (
                    <label key={source}>
                      <input
                        type="checkbox"
                        checked={
                          shownSources.length === 0 ||
                          shownSources.includes(source)
                        }
                        onChange={(e) => {
                          const selected = shownSources.length
                            ? shownSources
                            : offeredSources.map(([code]) => code);
                          const next = e.target.checked
                            ? [...selected, source]
                            : selected.filter((item) => item !== source);
                          if (next.length)
                            onChange({
                              ...value,
                              sources:
                                next.length === offeredSources.length
                                  ? []
                                  : next,
                            });
                        }}
                      />
                      {label}
                    </label>
                  ))}
                </div>
              ) : (
                <>
                  <div className="se-chips">
                    {value[key].map((item) => (
                      <button
                        key={item}
                        type="button"
                        className="se-chip"
                        aria-label={`Remove ${item}`}
                        onClick={() =>
                          onChange({
                            ...value,
                            [key]: value[key].filter(
                              (choice) => choice !== item,
                            ),
                          })
                        }
                      >
                        {item}
                        <X size={12} />
                      </button>
                    ))}
                  </div>
                  <SuggestedValue
                    label={`Add ${LABELS[key]} value`}
                    suggestions={choices[key]}
                    selected={value[key]}
                    onSelect={(text) => addValue(key, text)}
                  />
                  <p className="se-hint">
                    Type a value to save it even if no vehicles match yet.
                  </p>
                </>
              )}
              <button
                type="button"
                className="se-text-button"
                onClick={() => setEditing(null)}
              >
                Done
              </button>
            </div>
          )}
        </div>
      ))}
      {visible.length < FILTERS.length && (
        <DropdownMenu open={adding} onOpenChange={setAdding} modal={false}>
          <DropdownMenuTrigger asChild>
            <Button
              type="button"
              variant="outline"
              size="sm"
              className="self-start"
            >
              <Plus size={14} />
              Add filter
            </Button>
          </DropdownMenuTrigger>
          <DropdownMenuContent container={container} align="start">
            {FILTERS.filter((key) => !visible.includes(key)).map((key) => (
              <DropdownMenuItem
                key={key}
                onSelect={() => {
                  setAdding(false);
                  setVisible([...visible, key]);
                  setEditing(key);
                }}
              >
                {LABELS[key]}
              </DropdownMenuItem>
            ))}
          </DropdownMenuContent>
        </DropdownMenu>
      )}
    </div>
  );
}

export function SortField({
  value,
  onChange,
}: {
  value: SearchCriteria;
  onChange: (value: SearchCriteria) => void;
}) {
  const id = useId();
  const container = useContext(EditorPortal);
  return (
    <Field orientation="horizontal">
      <FieldLabel htmlFor={id}>Sort results</FieldLabel>
      <Select
        value={value.sortBy}
        onValueChange={(sortBy) => onChange({ ...value, sortBy })}
      >
        <SelectTrigger id={id} className="min-w-35 sm:min-w-40">
          <SelectValue />
        </SelectTrigger>
        <SelectContent container={container}>
          <SelectGroup>
            {SEARCH_SORT_OPTIONS.map(({ key, label }) => (
              <SelectItem key={key} value={key}>
                {label}
              </SelectItem>
            ))}
          </SelectGroup>
        </SelectContent>
      </Select>
    </Field>
  );
}
