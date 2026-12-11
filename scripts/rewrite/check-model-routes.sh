#!/usr/bin/env bash
set -euo pipefail
repo=$(git rev-parse --show-toplevel)
directory=$(realpath -- "${1:?Pass the directory visibility capture}")
rollups=$(realpath -- "${2:?Pass the make rollup capture}")
history=$(realpath -- "${3:?Pass the model URL history capture}")
revision=$(bun -e 'console.log((await Bun.file(process.argv[1]).json()).references.find(r=>r.name==="junkyard-index").revision)' "$repo/references.lock.json")
cd "$repo/.reference/junkyard-index"
test "$(git rev-parse HEAD)" = "$revision"
git diff --quiet HEAD -- src/lib src/server/model-url-history.ts
bun --conditions=react-server run - "$repo" "$directory" "$rollups" "$history" <<'JS'
import assert from "node:assert/strict";
import { createClient } from "@libsql/client";
import { drizzle } from "drizzle-orm/libsql";
import { MakeInventory } from "./src/lib/make-inventory.ts";
import { ModelRedirect } from "./src/lib/model-redirect.ts";
import { VehicleName } from "./src/lib/vehicle-name.ts";
import { findModelRedirect } from "./src/server/model-url-history.ts";
const [repo, directory, capture, historyFile] = process.argv.slice(2);
const {makePages}=await import(repo+"/edge/packages/inventory/src/make-pages.ts");
const {modelRoutes,resolveModel}=await import(repo+"/edge/packages/inventory/src/model-route.ts");
const {catalogVisibility}=await import(repo+"/edge/packages/inventory/src/source-visibility.ts");
const facts=await Bun.file(directory).json();
const {rollups}=await Bun.file(capture).json();
const history=await Bun.file(historyFile).json();
const {hidden}=catalogVisibility(facts.capturedAt,facts.publications,facts.ownerHidden);
const rows=rollups.filter(([source])=>!hidden.has(source) && source!=="upullitne" && source!=="brandywine")
  .map(([source,code,make,model,count,minYear,maxYear])=>({source,code,make,model,count,minYear,maxYear}));
const makes=MakeInventory.makes(rows);
const modelMap=new Map(makes.map(make=>[make.key,MakeInventory.models(make,rows.filter(row=>VehicleName.makeKey(row.make)===make.key))]));
const locate=segment=>makes.find(make=>VehicleName.sameSlug(make.slug,segment)||make.key===VehicleName.makeKey(segment));
const candidate=modelRoutes(makePages(facts,rollups),history);
const urls=new Set(history.map(([path])=>path).filter(path=>/^\/cars\/[^/]+\/[^/]+$/u.test(path)));
for(const models of modelMap.values())for(const model of models){
  urls.add(model.href);
  urls.add(model.href.replaceAll("-","").toUpperCase().replace("/CARS/","/cars/"));
}
urls.add("/cars/ford/rewrite-no-such-model");
const client=createClient({url:"file::memory:"});
try {
  await client.execute("CREATE TABLE vehicle_model_redirect (from_path TEXT PRIMARY KEY NOT NULL,to_path TEXT NOT NULL)");
  for(let i=0;i<history.length;i+=500)
    await client.batch(history.slice(i,i+500).map(args=>({sql:"INSERT INTO vehicle_model_redirect VALUES (?,?)",args})));
  const db=drizzle(client);
  let live=0,retired=0,unknown=0;
  for(const path of urls){
    const [,,makeSlug,modelSlug]=path.split("/");
    const make=locate(makeSlug);
    const models=make ? modelMap.get(make.key) : [];
    const key=make && VehicleName.modelKey(make.name,modelSlug.replaceAll("-"," "));
    const model=models.find(m=>m.key===key) ?? models.find(m=>VehicleName.sameSlug(m.slug,modelSlug));
    let expected=null;
    if (model) {
      expected={kind:"live",href:model.href};
      live++;
    } else {
      const record=await findModelRedirect(db,path);
      if(record){
        const targetPath=record.toPath || ModelRedirect.parent(path);
        const targetMake=locate(targetPath.split("/")[2] ?? "");
        const target=targetMake ? {make:targetMake, models:modelMap.get(targetMake.key)} : null;
        expected={kind:"retired",href:ModelRedirect.destination(targetPath,target)};
        retired++;
      } else unknown++;
    }
    assert.deepStrictEqual(resolveModel(candidate,makeSlug,modelSlug),expected,path);
  }
  console.log(JSON.stringify({paths:urls.size,live,retired,unknown}));
} finally {
  client.close();
}
JS
