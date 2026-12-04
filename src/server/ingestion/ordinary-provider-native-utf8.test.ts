import { expect, test } from "bun:test";
import { spawnSync } from "node:child_process";

test("Ordinary provider clients retain original UTF-8 and preserve transport and parsed output", () => {
  // Native Undici diagnostics require Node. The agent routes every socket
  // to local TLS and refuses hosts outside the fixture.
  const script = `
    import assert from "node:assert/strict";
    import { execFileSync } from "node:child_process";
    import { createHash } from "node:crypto";
    import { mkdtempSync, readFileSync, rmSync } from "node:fs";
    import { createServer } from "node:https";
    import { tmpdir } from "node:os";
    import { join } from "node:path";
    import { connect } from "node:tls";
    import { gunzipSync, gzipSync } from "node:zlib";
    import { Agent } from "undici";
    import { Effect } from "effect";
    import {fetchGopullitPage, GOPULLIT_ORIGIN} from "./src/server/ingestion/gopullit-client.ts";
    import {gopullitPageUrl} from "./src/server/ingestion/gopullit-pages.ts";
    import { readSandwPage } from "./src/server/ingestion/sandw-client.ts";
    import { streamSandwInventory } from "./src/server/ingestion/sandw-connector.ts";
    import { SANDW_ORIGIN, SANDW_OWNER, SANDW_API, SANDW_CATALOG, SANDW_YARD } from "./src/server/ingestion/sandw-yard-metadata.ts";
    import { fetchFenixPage } from "./src/server/ingestion/fenix-client.ts";
    import { fenixPageUrl } from "./src/server/ingestion/fenix-parser.ts";
    import { FENIX_INVENTORY_URL, FENIX_ORIGIN } from "./src/server/ingestion/fenix-yard-metadata.ts";
    import { fetchWeberbrothersPage } from "./src/server/ingestion/weberbrothers-client.ts";
    import { parseWeberbrothersCatalog, parseWeberbrothersDetail } from "./src/server/ingestion/weberbrothers-parser.ts";
    import { WEBERBROTHERS_CATALOG, WEBERBROTHERS_ORIGIN, WEBERBROTHERS_YARD } from "./src/server/ingestion/weberbrothers-yard-metadata.ts";
    import { weberbrothersFixtureListing, weberbrothersFixturePost } from "./src/server/ingestion/weberbrothers-test-fixtures.ts";
    import { compileOrdinaryProviderArchive, ordinaryProviderSnapshotDigest, ordinaryProviderUtf8 } from "./src/server/ingestion/ordinary-provider-archive.ts";
    import { collectProviderReceipts } from "./src/server/ingestion/ordinary-provider-receipts.ts";

    import { TRITOWN_ORIGIN, TRITOWN_YARD } from "./src/server/ingestion/tritown-yard-metadata.ts";
    import { tritownPagePath } from "./src/server/ingestion/tritown-target.ts";
    import { tritownTestContext, tritownTestPage } from "./src/server/ingestion/tritown-test-fixtures.ts";
    import { streamTritownInventoryWithRequestGate } from "./src/server/ingestion/tritown-connector.ts";
    import { fetchIPullUPullCatalog } from "./src/server/ingestion/ipullupull-client.ts";
    import { IPULLUPULL_EXPORT_URL, IPULLUPULL_ORIGIN } from "./src/server/ingestion/ipullupull-controls.ts";
    import { readByotPage } from "./src/server/ingestion/byot-client.ts";
    import { BYOT_ARRIVALS_URL, BYOT_ORIGIN } from "./src/server/ingestion/byot-directory.ts";
    import { PONTIAC_ORIGIN, PONTIAC_YARD } from "./src/server/ingestion/pontiac-yard-metadata.ts";
    import { streamPontiacInventoryWithRequestGate } from "./src/server/ingestion/pontiac-connector.ts";
    import { pontiacContactHtml, pontiacDetailRecord, pontiacSearchRecord } from "./src/server/ingestion/pontiac-test-fixtures.ts";
    const hosts = new Set([new URL(PONTIAC_ORIGIN).hostname,new URL(GOPULLIT_ORIGIN).hostname,new URL(IPULLUPULL_ORIGIN).hostname, new URL(BYOT_ORIGIN).hostname, new URL(TRITOWN_ORIGIN).hostname, new URL(SANDW_ORIGIN).hostname, new URL(WEBERBROTHERS_ORIGIN).hostname, new URL(FENIX_ORIGIN).hostname]);
    const dir = mkdtempSync(join(tmpdir(), "jyi-native-utf8-"));
    const cert = join(dir, "cert.pem"), key = join(dir, "key.pem");
    execFileSync("openssl", ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "1",
      "-subj", "/CN=ordinary-provider-fixture", "-addext", "subjectAltName="+[...hosts].map(host=>"DNS:"+host).join(","),
      "-out", cert, "-keyout", key], {stdio:"ignore"});
    const ca = readFileSync(cert);
    const bom = Buffer.from([0xef, 0xbb, 0xbf]);
    const listing = Buffer.from(weberbrothersFixtureListing());
    const detail = Buffer.concat([bom, gunzipSync(readFileSync(
      "src/server/ingestion/weberbrothers-test-fixtures/murano.html.gz"))]);
    const {captures} = JSON.parse(gunzipSync(readFileSync(
      "src/server/ingestion/fenix-test-fixtures/expanded-census.json.gz")).toString("utf8"));
    const fenix = (yard, order, page) => {
      const capture = captures.find(row => row.yard === yard && row.order === order && row.page === page);
      assert(capture);
      return Buffer.from(capture.raw);
    };
    const fenixPage = fenixPageUrl("ASC", 2);
    const sandw = JSON.parse(gunzipSync(readFileSync("src/server/ingestion/sandw-test-fixtures/native.json.gz")));
    const sandwPages = [
      [SANDW_OWNER,sandw.owner], [SANDW_CATALOG,sandw.scope], [SANDW_API,sandw.opening],
      [SANDW_API,"\\uFEFF"+sandw.closing], [SANDW_OWNER,sandw.owner+"\\n"],
    ].map(([target,text]) => ({target, yard:SANDW_YARD.code, cookie:"", content:Buffer.from(text)}));
    const goPages = [Buffer.from(JSON.stringify([{id:12,title:"2011 Ford Focus",created_at:"2026-12-04"}])), Buffer.from("[]")].map((content,index)=>({target:gopullitPageUrl(index+1),cookie:"",content}));
    const csv = {target:IPULLUPULL_EXPORT_URL, cookie:"", content:readFileSync("src/server/ingestion/fixtures/ipullupull-sample.csv")};
    const arrivals = {target:BYOT_ARRIVALS_URL, yard:"1123", cookie:"", content:Buffer.from("[]")};
    const expected = [
      {target:WEBERBROTHERS_CATALOG, yard:WEBERBROTHERS_YARD.code, cookie:"", content:listing},
      {target:weberbrothersFixturePost.url, yard:WEBERBROTHERS_YARD.code, cookie:"", content:detail},
      {target:FENIX_INVENTORY_URL, yard:"elmira", cookie:"fnx_location=1", content:fenix("elmira","DESC",1)},
      {target:FENIX_INVENTORY_URL, yard:"binghamton", cookie:"fnx_location=2", content:fenix("binghamton","DESC",1)},
      {target:fenixPage, yard:"elmira", cookie:"fnx_location=1", content:fenix("elmira","ASC",2)},
      {target:TRITOWN_ORIGIN+"/cars/",yard:TRITOWN_YARD.code,cookie:"",content:Buffer.from(tritownTestContext)},
      {target:TRITOWN_ORIGIN+tritownPagePath(1,"6a9d8ed595"),yard:TRITOWN_YARD.code,cookie:"",content:Buffer.concat([bom,Buffer.from(tritownTestPage(1,2))])},
      {target:TRITOWN_ORIGIN+tritownPagePath(2,"6a9d8ed595"),yard:TRITOWN_YARD.code,cookie:"",content:Buffer.from(tritownTestPage(2,2))},
    ];
    const missingDonor = { ...pontiacSearchRecord, vehicleID: 15918205, stockID: "P52090" };
    const pontiacPages = [
      ["/used-car-parts-pontiac", pontiacContactHtml],
      ["/api/vehicles/recent/105", [{...pontiacSearchRecord, storeNumber:105, vehicleMake:"NISSAN"}]],
      ["/api/vehicles/years", [{modelYear:2007}]],
      ["/api/vehicles/make/2007", [{vehicleMake:"Nissan"}]],
      ["/api/vehicles/model/2007/Nissan", [{hollanderModel:"Armada", trueModel:"ARMADA", mmdCD:"NIS", mmdCategory:"A"}]],
      ["/api/vehicles/search/?store=105&year=2007&make=Nissan&model=Armada", [pontiacSearchRecord,missingDonor]],
      ["/api/vehicles/15918204", pontiacDetailRecord],
      ["/api/vehicles/15918205", null],
    ].map(([path,body]) => ({target:PONTIAC_ORIGIN+path, yard:PONTIAC_YARD.code, cookie:"", content:body===null?null:Buffer.from(typeof body==="string"?body:JSON.stringify(body))}));
    const documents = [...expected, csv, arrivals,...goPages,...pontiacPages];
    const received = [];
    let sandwReads = 0;
    const server = createServer({cert:ca, key:readFileSync(key)}, (req, res) => {
      const target = "https://" + req.headers.host + req.url;
      const cookie = req.headers.cookie ?? "";
      received.push({target, cookie});
      const body = new URL(target).origin === SANDW_ORIGIN
        ? sandwPages[sandwReads++ % sandwPages.length].content
        : documents.find(row => row.target === target && row.cookie === cookie)?.content;
      if (!body) { res.writeHead(404); res.end(); return; }
      const encoded = gzipSync(body);
      if (target === BYOT_ARRIVALS_URL) assert.equal(req.headers.location, arrivals.yard);
      const json = target.startsWith(PONTIAC_ORIGIN+"/api/") || target.startsWith(GOPULLIT_ORIGIN+"/") || target === BYOT_ARRIVALS_URL || target === SANDW_API || req.url.startsWith("/?wpcm-ajax=");
      const type = target === IPULLUPULL_EXPORT_URL ? "text/csv" : json ? "application/json" : "text/html";
      res.writeHead(200, {"content-type":type,"content-encoding":"gzip","content-length":encoded.length});
      res.end(encoded);
    });
    await new Promise(resolve => server.listen(0,"127.0.0.1",resolve));
    const sockets = new Agent({connect(options, done) {
      assert(hosts.has(options.hostname));
      const socket = connect({host:"127.0.0.1", port:server.address().port, servername:options.hostname, ca});
      socket.once("secureConnect", () => done(null,socket));
      socket.once("error", done);
    }});
    const original = globalThis.fetch;
    globalThis.fetch = (url, init) => {
      assert(hosts.has(new URL(url).hostname));
      return original(url, {...init, dispatcher:sockets});
    };
    const step = {runId:"00000000-0000-4000-8000-000000000001", stepId:"fixture", attempt:1};
    const gate = request => request;
    const providers = [
      {source:"pontiac",origin:PONTIAC_ORIGIN,expected:pontiacPages,crawl:async()=>{
        const vehicles=[];
        const result=await Effect.runPromise(streamPontiacInventoryWithRequestGate({onBatch:batch=>Effect.sync(()=>vehicles.push(...batch))},gate));
        assert.equal(result.status,"complete");
        assert.equal(result.pagesProcessed,8);
        assert.equal(result.accounting.recordsExcluded,1);
        assert.deepEqual(vehicles.map(v=>v.stockNumber),["P52089"]);
        return {vehicles,result};
      }},
      {source:"gopullit",origin:GOPULLIT_ORIGIN,expected:goPages,pages:1,crawl:async()=>{
        const pages=[];
        for(const n of [1,2])pages.push(await Effect.runPromise(fetchGopullitPage(n,gate)));
        assert.deepEqual(pages.map(p=>p.length),[1,0]);return pages;
      }},
      {source:"ipullupull", origin:IPULLUPULL_ORIGIN, expected:[csv], crawl:async () => {
        const rows = await Effect.runPromise(fetchIPullUPullCatalog(gate));
        assert.equal(rows.length,4);
        return rows;
      }},
      {source:"byot", origin:BYOT_ORIGIN, expected:[arrivals], crawl:async () => {
        const text = await Effect.runPromise(readByotPage(BYOT_ARRIVALS_URL,arrivals.yard,gate));
        assert.deepEqual(JSON.parse(text),[]);
        return text;
      }},
      {source:"weberbrothers", origin:WEBERBROTHERS_ORIGIN, expected:expected.slice(0,2), crawl:async () => {
        const catalog = parseWeberbrothersCatalog(await Effect.runPromise(fetchWeberbrothersPage(WEBERBROTHERS_CATALOG,gate)),WEBERBROTHERS_CATALOG);
        const donor = parseWeberbrothersDetail(await Effect.runPromise(fetchWeberbrothersPage(weberbrothersFixturePost.url,gate)),weberbrothersFixturePost);
        assert.equal(donor.fields.VIN,"5N1AZ3BS4SC111240");
        return [catalog, donor];
      }},
      {source:"sandw", origin:SANDW_ORIGIN, expected:sandwPages, crawl:async () => {
        const result = await Effect.runPromise(streamSandwInventory({
          previousUniqueInventory:624, readPage:(url)=>readSandwPage(url,gate), onBatch:()=>Effect.void,
        }));
        assert.equal(result.status,"complete");
        assert.equal(result.count,624);
        return result;
      }},
      {source:"fenix", origin:FENIX_ORIGIN, expected:expected.slice(2,5), crawl:async () => {
        const elmira = await Effect.runPromise(fetchFenixPage(FENIX_INVENTORY_URL,"elmira","DESC",1,gate));
        const binghamton = await Effect.runPromise(fetchFenixPage(FENIX_INVENTORY_URL,"binghamton","DESC",1,gate));
        const older = await Effect.runPromise(fetchFenixPage(fenixPage,"elmira","ASC",2,gate));
        assert.notEqual(elmira.hash,binghamton.hash);
        return [elmira,binghamton,older];
      }},
      {source:"tritown", origin:TRITOWN_ORIGIN, expected:expected.slice(5), pages:2, crawl:async () => {
        const vehicles=[];
        const result=await Effect.runPromise(streamTritownInventoryWithRequestGate({
          onBatch:batch=>Effect.sync(()=>{vehicles.push(...batch);}),
        },gate));
        assert.equal(result.status,"complete");
        assert.equal(result.pagesProcessed,2);
        assert.equal(vehicles.length,10);
        return vehicles;
      }},
    ];
    try {
      for (const provider of providers) {
        const {source, origin, expected, crawl} = provider;
        const start = received.length;
        const previous = await crawl();
        const segments = [];
        const collector = collectProviderReceipts(source,origin,step,async (pathname,compressed) => {
          segments.push({pathname,compressed});
        });
        assert.deepEqual(await collector.run(crawl),previous);
        const calls = expected.map(({target,cookie}) => ({target,cookie}));
        assert.deepEqual(received.slice(start),[...calls,...calls]);
        const pages = provider.pages ?? calls.length;
        const snapshotSha256 = ordinaryProviderSnapshotDigest([],[]);
        await collector.checkpoint({before:"start",after:"finished",pagesBefore:0,pagesAfter:pages,snapshotSha256});
        assert.equal(segments.length,1);
        const archive = compileOrdinaryProviderArchive({source,origin,runId:step.runId,startCursor:"start",terminalCursor:"finished",pages},segments);
        const bodies = expected.filter(entry => entry.content !== null);
        assert.equal(archive.documents.length,bodies.length);
        for (const [index, document] of archive.documents.entries()) {
          const {target, yard, content} = bodies[index];
          assert.equal(document.target,target);
          assert.equal(document.yard,yard);
          assert.deepEqual(document.nativeUtf8,{
            bytes:content.length, sha256:createHash("sha256").update(content).digest("hex"),
            bom:content.subarray(0,3).equals(bom),
          });
          assert.deepEqual(ordinaryProviderUtf8(document.document,document.nativeUtf8.bom),content);
        }
        for (const [i,attempt] of archive.checkpoints[0].attempts.entries()) {
          if (expected[i].content === null) {
            assert.equal(attempt.status,404);
            assert.equal(attempt.document,null);
            assert.equal(attempt.missingDetail,true);
          } else {
            assert.equal(attempt.status,200);
            assert.notEqual(attempt.finishedAt,null);
          }
        }
        const stored = JSON.parse(gunzipSync(segments[0].compressed).toString("utf8"));
        function rejectsAltered(edit, diagnostic) {
          const changed = structuredClone(stored);
          edit(changed.attempts);
          const raw = Buffer.from(JSON.stringify(changed));
          const digest = createHash("sha256").update(raw).digest("hex");
          const pathname = segments[0].pathname.replace(/[a-f0-9]{64}(?=-)/,digest);
          assert.throws(() => compileOrdinaryProviderArchive(
            {source,origin,runId:step.runId,startCursor:"start",terminalCursor:"finished",pages},
            [{pathname,compressed:gzipSync(raw)}]),diagnostic);
        }
        if (source === "pontiac") {
          rejectsAltered(attempts => { attempts.at(-1).target=PONTIAC_ORIGIN+"/api/vehicles/15918204"; }, /order/);
          rejectsAltered(attempts => { delete attempts.at(-1).missingDetail; }, /invalid wire/);
          rejectsAltered(attempts => { attempts.at(-1).target=PONTIAC_ORIGIN+"/api/vehicles/years"; }, /invalid wire/);
        }
        if (source === "sandw") {
          rejectsAltered(attempts => { [attempts[0],attempts[1]] = [attempts[1],attempts[0]]; }, /in order/);
          rejectsAltered(attempts => { delete attempts[2].document.nativeUtf8; }, /native UTF-8 evidence/);
          rejectsAltered(attempts => { attempts[3].yard = "other"; }, /invalid wire or body evidence/);
        }
        assert(stored.attempts.every(({yard,document: _body, ...attempt}, index) =>
          yard === expected[index].yard && !JSON.stringify(attempt).includes("fnx_location")));
      }
    } finally {
      globalThis.fetch = original;
      server.closeAllConnections();
      await sockets.close();
      await new Promise(done => server.close(done));
      rmSync(dir,{recursive:true,force:true});
    }
  `;
  const result = spawnSync(
    "node",
    ["--import", "tsx", "--input-type=module", "-e", script],
    { encoding: "utf8", timeout: 20_000 },
  );
  expect({ status: result.status, stderr: result.stderr }).toEqual({
    status: 0,
    stderr: "",
  });
}, 25_000);
