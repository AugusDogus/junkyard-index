import { expect, test } from "bun:test";
import { spawnSync } from "node:child_process";

// Node's built-in fetch emits the production diagnostics. Only its TLS socket
// connects to the loopback fixture; the original method, URL and body stay intact.
test("attributes simultaneous physical GETs and POSTs to the native steps that sent them", () => {
  const result = spawnSync(
    "node",
    [
      "--import",
      "tsx",
      "--input-type=module",
      "-e",
      `
    import assert from "node:assert/strict";
    import { execFileSync } from "node:child_process";
    import { createHash } from "node:crypto";
    import fs from "node:fs";
    import https from "node:https";
    import tls from "node:tls";
    import os from "node:os";
    import path from "node:path";
    import { observePullapartStep, observedPullapartFetch } from "./src/server/ingestion/pullapart-wire-census.ts";
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "pap-census-"));
    const host = "inventoryservice.pullapart.com";
    const body = JSON.stringify({Locations:[7],MakeID:2,Models:[],Years:[]});
    const hash = (text) => createHash("sha256").update(text).digest("hex");
    let server;
    try {
      execFileSync("openssl", ["req","-x509","-newkey","rsa:2048","-nodes","-days","1",
        "-subj","/CN="+host,"-addext","subjectAltName=DNS:"+host,
        "-keyout",root+"/key","-out",root+"/cert"], {stdio:"ignore"});
      const cert = fs.readFileSync(root+"/cert");
      const received = [];
      server = https.createServer({key:fs.readFileSync(root+"/key"),cert}, async (req,res) => {
        const parts=[]; for await (const c of req) parts.push(c);
        received.push([req.method,req.url,Buffer.concat(parts).toString()]);
        res.writeHead(req.url.includes("redacted") ? 403 : 200); res.end("[]");
      });
      await new Promise(resolve=>server.listen(0,"127.0.0.1",resolve));
      const connect = tls.connect;
      tls.connect = (opts,...rest) => {
        assert.equal(opts.host,host);
        return connect.call(tls,{...opts,host:"127.0.0.1",port:server.address().port,servername:host,ca:cert},...rest);
      };
      const visit = async (route,init) => (await (observedPullapartFetch() ?? fetch)("https://"+host+route,init ?? {})).text();
      const receipts=[];
      const save = async c=>{receipts.push(c)};
      await Promise.all([
        observePullapartStep(()=>visit("/Vehicle/Search",{method:"POST",body}),save),
        observePullapartStep(async ()=>{
          await visit("/Make/OnYard?locations=8");
          await visit("/unexpected?redacted=private");
        },save),
      ]);
      assert.equal(received.length,3);
      const post=receipts.find(c=>c.sends.length===1);
      const get=receipts.find(c=>c.sends.length===2);
      assert.ok(["wire","dispatch-input"].includes(post.sends[0].route.bodyEvidence));
      assert.deepEqual(post.sends[0].route,{method:"POST",bodyEvidence:post.sends[0].route.bodyEvidence,bodySha256:hash(body),yard:"7"});
      assert.deepEqual(get.sends[0].route,{method:"GET",bodyEvidence:"wire",bodySha256:hash(""),yard:"8"});
      assert.equal(get.sends[1].route,null); assert.equal(get.sends[1].status,403);
      for (const c of receipts) for (const s of c.sends) assert.ok(s.finishedAt >= s.sentAt && !s.failed);
      assert.ok(!JSON.stringify(receipts).includes("private"));
      const before=received.length;
      assert.equal(await observePullapartStep(()=>visit("/Make/OnYard?locations=8"),async()=>{throw Error()}),"[]");
      assert.equal(received.length,before+1);
    } finally {
      server?.closeAllConnections(); if(server) await new Promise(resolve=>server.close(resolve));
      fs.rmSync(root,{recursive:true,force:true});
    }
  `,
    ],
    { encoding: "utf8", timeout: 45_000 },
  );
  expect({
    status: result.status,
    signal: result.signal,
    error: result.error?.message,
    stderr: result.status === 0 ? "" : result.stderr,
  }).toEqual({ status: 0, signal: null, error: undefined, stderr: "" });
}, 60_000);
