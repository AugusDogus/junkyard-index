import { expect, test } from "bun:test";
import { spawnSync } from "node:child_process";

// Node's native fetch supplies Undici diagnostics. The fixture permits
// only the owned Central URL, and routes every socket to local TLS.
test("certifies Central's winning cursor and attributes each send to Franklin with capture on or off", () => {
  const script = `
    import assert from "node:assert/strict";
    import { execFileSync } from "node:child_process";
    import { mkdtempSync, readFileSync, rmSync } from "node:fs";
    import { createServer } from "node:https";
    import { tmpdir } from "node:os";
    import { join } from "node:path";
    import { connect } from "node:tls";
    import { Agent } from "undici";
    import { Effect } from "effect";
    import { CentralCursor } from "./src/server/ingestion/central-cursor.ts";
    import { observeCrawlHttp } from "./src/server/ingestion/crawl-http-observer.ts";
    import { CrawlTraffic, crawlTraffic } from "./src/server/ingestion/crawl-traffic.ts";
    import { streamCentralInventoryWithRequestGate } from "./src/server/ingestion/central-connector.ts";
    import { CENTRAL_MAKES, CENTRAL_ORIGIN, CENTRAL_ROOT } from "./src/server/ingestion/central-yard-metadata.ts";
    import { centralFixtureDirectory, centralFixtureMake, centralFixtureModel, centralFixtureModelPage, centralFixtureRecord, centralFixtureRoot } from "./src/server/ingestion/central-test-fixtures.ts";
    import { collectProviderReceipts } from "./src/server/ingestion/ordinary-provider-receipts.ts";
    import { configuredProviderReceipts, providerReceiptEnabled } from "./src/server/ingestion/ordinary-provider-receipt-store.ts";
    import { compileOrdinaryProviderArchive, OrdinaryProviderArchive, ordinaryProviderSnapshotDigest } from "./src/server/ingestion/ordinary-provider-archive.ts";
    import { fetchProviderBody } from "./src/server/ingestion/provider-http-client.ts";
    import { gunzipSync } from "node:zlib";

    const dir = mkdtempSync(join(tmpdir(), "jyi-central-capture-"));
    const cert = join(dir, "cert.pem"), key = join(dir, "key.pem");
    execFileSync("openssl", ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "1",
      "-subj", "/CN=centralautoliq.com", "-addext", "subjectAltName=DNS:centralautoliq.com",
      "-out", cert, "-keyout", key], { stdio: "ignore" });
    const owner = readFileSync(cert);
    const make = {...centralFixtureMake, count: 2000};
    const models = [0,1].map(i => ({...centralFixtureModel, path: centralFixtureModel.path+i, label: "ILX"+i, count: 1000}));
    const pages = new Map([
      [CENTRAL_ROOT, centralFixtureRoot],
      [CENTRAL_MAKES, centralFixtureDirectory([make], "makes")],
      [CENTRAL_ORIGIN + make.path, centralFixtureDirectory(models, "models")],
    ]);
    for (const [i,model] of models.entries()) pages.set(CENTRAL_ORIGIN + model.path,
      centralFixtureModelPage(Array.from({length:1000}, (_,j)=>centralFixtureRecord(i*1000+j+1,model.label)),make,model));
    const received=[];
    let refused=false;
    const server=createServer({cert:owner,key:readFileSync(key)},(req,res)=>{
      const target=CENTRAL_ORIGIN+req.url;
      received.push(target);
      if (req.url==="/retry" && !refused) { refused=true; res.writeHead(503); res.end("busy"); return; }
      const body=req.url==="/retry"?"ready":pages.get(target);
      if (body===undefined) { res.writeHead(404); res.end(); return; }
      res.writeHead(200,{"content-type":"text/html","content-length":Buffer.byteLength(body)});
      res.end(body);
    });
    await new Promise(resolve=>server.listen(0,"127.0.0.1",resolve));
    const sockets=new Agent({connect(options,done){
      assert.equal(options.hostname,"centralautoliq.com");
      const socket=connect({host:"127.0.0.1",port:server.address().port,servername:"centralautoliq.com",ca:owner});
      socket.once("secureConnect",()=>done(null,socket));
      socket.once("error",done);
    }});
    const original=globalThis.fetch;
    globalThis.fetch=(url,init)=>{
      assert.equal(new URL(url).origin,CENTRAL_ORIGIN);
      return original(url,{...init,dispatcher:sockets});
    };
    const step={runId:"00000000-0000-4000-8000-000000000001",stepId:"fixture",attempt:1};
    const segments=[];
    const store=async(pathname,compressed)=>{segments.push({pathname,compressed});};
    const initial=CentralCursor.serialize(CentralCursor.initial);
    const gate=request=>request;
    observeCrawlHttp();
    async function crawl(enabled){
      const first=received.length;
      const traffic = new CrawlTraffic();
      let cursor=CentralCursor.initial, offset=0, vehicles=[];
      for(let i=0;cursor.phase!=="complete";i++){
        assert(i<8);
        const before=CentralCursor.serialize(cursor);
        const collect=enabled?collectProviderReceipts("central",CENTRAL_ORIGIN,{...step,stepId:"step-"+i},store):null;
        const execute=()=>Effect.runPromise(streamCentralInventoryWithRequestGate({
          startCursor:cursor, maxPages:2, now:()=>Date.parse("2026-12-02T12:00:00Z"),
          onBatch:(batch)=>Effect.sync(()=>{vehicles=batch;}),
        },gate));
        const result = await crawlTraffic.run(traffic, () => collect ? collect.run(execute) : execute());
        cursor=result.cursor;
        await collect?.checkpoint({before,after:CentralCursor.serialize(cursor),pagesBefore:offset,pagesAfter:offset+result.pagesProcessed,snapshotSha256:ordinaryProviderSnapshotDigest(cursor.phase==="complete"?vehicles:[],result.observedVins)});
        offset+=result.pagesProcessed;
      }
      const rows = traffic.rows();
      assert.equal(rows.reduce((total, row) => total + row.count, 0), received.length - first);
      for (const row of rows) {
        assert.equal(row.host, "centralautoliq.com");
        assert.equal(row.yard, "franklin");
      }
      return {vehicles,pages:offset,terminal:CentralCursor.serialize(cursor),targetOrder:received.slice(first)};
    }
    try {
      const disabled=await crawl(false);
      assert.equal(segments.length,0);
      assert.equal(configuredProviderReceipts("central",step.runId,step,"unused"),null);
      assert.equal(providerReceiptEnabled("central"),false);
      const actual=await crawl(true);
      assert.deepEqual(actual,disabled);
      assert.equal(actual.vehicles.length,2000);
      assert.equal(actual.pages,7);
      assert.equal(segments.length,4);
      const oracle={source:"central",origin:CENTRAL_ORIGIN,runId:step.runId,startCursor:initial,terminalCursor:actual.terminal,pages:actual.pages};
      const archive=compileOrdinaryProviderArchive(oracle,segments);
      // Older ordinary producers omit the optional archive yard.
      const documents = archive.documents.map(({ yard, ...document }) => {
        if (yard !== undefined) assert.equal(yard, "franklin");
        return document;
      });
      assert.deepEqual(documents, actual.targetOrder.map(target=>({target,document:pages.get(target)})));
      assert.equal(archive.checkpoints.at(-1).checkpoint.snapshotSha256, ordinaryProviderSnapshotDigest(actual.vehicles,[]));
      assert.throws(()=>compileOrdinaryProviderArchive(oracle,segments.slice(1)),/gap/);
      assert.throws(()=>compileOrdinaryProviderArchive(oracle,[...segments,segments[0]]),/gap|conflicting/);
      const count=segments.length;
      process.env.VERCEL="1";
      process.env.VERCEL_ENV="preview";
      process.env.ORDINARY_PROVIDER_RECEIPT_SOURCES="central,unknown";
      assert.equal(providerReceiptEnabled("central"),false);
      process.env.VERCEL_ENV="production";
      assert.equal(providerReceiptEnabled("central"),true);
      assert.equal(providerReceiptEnabled("unknown"),false);
      assert.equal(configuredProviderReceipts("central",step.runId,undefined,"unused"),null);
      assert(configuredProviderReceipts("central",step.runId,step,"unused"));
      delete process.env.VERCEL;
      delete process.env.VERCEL_ENV;
      delete process.env.ORDINARY_PROVIDER_RECEIPT_SOURCES;
      const retry=collectProviderReceipts("central",CENTRAL_ORIGIN,step,store);
      const result=await retry.run(()=>Effect.runPromise(fetchProviderBody({
        url:CENTRAL_ORIGIN+"/retry", context:"fixture", receipt:true, redirect:"manual",
        retry:{retryLimit:1,retryBaseDelayMs:1,jitter:false},
        read:response=>response.text(),
      })));
      assert.equal(result,"ready");
      await retry.checkpoint({before:"0",after:"1",pagesBefore:0,pagesAfter:1,snapshotSha256:ordinaryProviderSnapshotDigest([],[])});
      assert.equal(segments.length,count+1);
      const entry=OrdinaryProviderArchive.parse(JSON.parse(gunzipSync(segments.at(-1).compressed).toString("utf8")));
      assert.deepEqual(entry.attempts.map(x=>[x.status,x.document?.text]),[[503,undefined],[200,"ready"]]);
      console.log(JSON.stringify({pages:actual.pages,vehicles:actual.vehicles.length,segments:count,retryStatuses:[503,200]}));
    } finally {
      globalThis.fetch=original;
      server.closeAllConnections();
      await sockets.close();
      await new Promise(done=>server.close(done));
      rmSync(dir,{recursive:true,force:true});
    }
  `;
  const result = spawnSync(
    "node",
    ["--import", "tsx", "--input-type=module", "-e", script],
    {
      encoding: "utf8",
      timeout: 20_000,
    },
  );
  expect({
    status: result.status,
    stderr: result.stderr,
    stdout: result.stdout.trim(),
  }).toEqual({
    status: 0,
    stderr: "",
    stdout:
      '{"pages":7,"vehicles":2000,"segments":4,"retryStatuses":[503,200]}',
  });
}, 25_000);
