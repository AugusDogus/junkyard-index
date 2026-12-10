import { expect, test } from "bun:test";
import { resolve, join } from "node:path";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { spawnSync } from "node:child_process";

test("the Node socket observer retains one catalog POST and two physical photo hops, then holds failed capture without a repeat", async () => {
  const built = await Bun.build({
    entrypoints: [resolve("src/server/ingestion/chesterfield-observed.ts")],
    target: "node",
    format: "esm",
  });
  const module = built.outputs[0];
  if (!built.success || !module)
    throw Error("Could not bundle the ordinary Node observer.");
  const code = `
    import assert from "node:assert/strict";
    import { createServer } from "node:http";
    import { createHash, randomUUID } from "node:crypto";
    const observer=await import(process.env.OBSERVER);
    const hash=b=>createHash("sha256").update(b).digest("hex");
    const paths=[];
    const server=createServer((req,res)=>{
      paths.push(req.url);
      req.resume();
      if(req.url==="/image")res.writeHead(302,{"location":"/terminal?signature=private"});
      else if(req.url==="/blocked")res.writeHead(429,{"retry-after":"120"});
      else res.writeHead(200);
      res.end(req.url==="/image"?"":"original bytes");
    });
    await new Promise(r=>server.listen(0,"127.0.0.1",r));
    const origin="http://127.0.0.1:"+server.address().port;
    const writes=[],journals=[];
    const ports={send:async(id,headers,body)=>{writes.push({id,headers,body});},retain:async j=>{journals.push(j);}};
    const run={runId:randomUUID(),stepId:"step-A",attempt:1};
    async function read(path,tag,method="GET") {
      const response=await observer.observeFetch(tag,()=>fetch(origin+path,{method,redirect:"manual",...(method==="POST"?{body:"token=test"}:{})}));
      const bytes=new Uint8Array(await response.arrayBuffer());
      const payload=response.status===302?{kind:"redirect",location:response.headers.get("location")}:method==="POST"?{kind:"html",bytes}:{kind:"image",bytes,decoded:hash(bytes),mime:"image/jpeg"};
      return observer.recordNative(tag,payload);
    }
    try {
      const captured=await observer.captureChesterfieldChunk(run,hash("cursor"),ports,async()=>{
        const page=await read("/catalog",observer.catalogRead(origin+"/catalog","page/1/2","token=test"),"POST");
        assert.ok(page);
        const donor=observer.catalogDonor("Fort Lee","000000000001",origin+"/image");
        assert.equal(donor.catalogAttemptId,page);
        const first=await read("/image",observer.photoRead(origin+"/image",donor,0,null));
        assert.ok(first);
        const target="/terminal?signature=private";
        assert.ok(await read(target,observer.photoRead(origin+target,donor,1,first)));
        observer.recordCached(donor,hash("cached"));
        return {cursor:{page:17},pagesProcessed:1,status:"paused"};
      });
      assert.equal(captured.value.cursor.page,17);assert.ok(captured.receipt);
      assert.deepEqual(writes.map(w=>w.headers["x-native-yards"]),["","Fort Lee","Fort Lee"]);
      assert.equal(writes[1].headers["x-native-location"],"/terminal?signature=private");
      assert.equal(writes[2].headers["x-native-redirect-from"],writes[1].id);
      assert.equal(writes[0].headers["x-native-request-sha256"],hash("token=test"));
      assert.equal(writes[2].headers["x-native-decoded-sha256"],hash("original bytes"));
      assert.equal(journals[0].next.cursorSha256,hash(JSON.stringify({page:17})));
      assert.equal(journals[0].stepId,"step-A");assert.equal(journals[0].cacheHits.length,1);
      assert.equal(journals[0].attempts.length,3);
      assert.equal(captured.receipt.sha256,hash(JSON.stringify(journals[0])));
      assert.ok(!JSON.stringify(journals[0]).includes("signature=private"));
      const errors=[], originalError=console.error;
      console.error=(...args)=>errors.push(args);
      const failed=await observer.captureChesterfieldChunk(run,hash("next"),{...ports,send:async()=>{throw Error("private transport detail");}},async()=>{
        await read("/catalog",observer.catalogRead(origin+"/catalog","page/1/3","token=test"),"POST");
        return {cursor:{page:18},pagesProcessed:1,status:"paused"};
      });
      console.error=originalError;
      assert.equal(failed.value.cursor.page,18);assert.equal(failed.receipt,null);
      assert.equal(errors.length,1);
      assert.deepEqual(errors[0][1],{chunkId:journals[1].chunkId,attemptId:journals[1].attempts[0].id,reason:"send-failed",httpStatus:null,skippedQueuedUploads:0});
      assert.ok(!JSON.stringify(errors).includes("private transport detail"));
      await assert.rejects(observer.captureChesterfieldChunk(run,hash("failed"),ports,async()=>{
        const tag=observer.catalogRead(origin+"/blocked","newest");
        const r=await observer.observeFetch(tag,()=>fetch(origin+"/blocked"));
        await r.text();throw Error("ordinary 429");
      }),/ordinary 429/);
      assert.equal(journals[2].attempts[0].status,429);
      assert.equal(journals[2].attempts[0].retryAfter,"120");
      assert.equal(journals[2].complete,false);
      assert.deepEqual(paths,["/catalog","/image","/terminal?signature=private","/catalog","/blocked"]);
    } finally {server.closeAllConnections();await new Promise(r=>server.close(r));}
  `;
  // The production fetch implementation emits Undici socket events in Node.
  const dir = await mkdtemp(join(tmpdir(), "chesterfield-wire-test-"));
  try {
    const path = join(dir, "observer.mjs");
    await Bun.write(path, module);
    const proc = spawnSync("node", ["--input-type=module", "-e", code], {
      encoding: "utf8",
      env: { NODE_ENV: "test", PATH: process.env.PATH, OBSERVER: path },
      maxBuffer: 2048 * 1024,
    });
    expect({
      status: proc.status,
      error: proc.error?.message,
      stderr: proc.stderr?.slice(-1500),
    }).toEqual({ status: 0, error: undefined, stderr: "" });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
