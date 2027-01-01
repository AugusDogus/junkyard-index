"""Route compiled billing calls to in-process providers. No network egress."""

import getpass
import json
import socket
import subprocess
import tempfile
from contextlib import contextmanager
from pathlib import Path

from workerd_fixture import wait_until_ready, worker, workerd


@contextmanager
def stripe_fixture(database_socket, signer):
    with tempfile.TemporaryDirectory(prefix="jyi-stripe-worker-") as directory:
        fixture = Path(directory)
        with socket.socket() as listener:
            listener.bind(("127.0.0.1", 0))
            port = listener.getsockname()[1]
        polar = {"production": True, "token": "fixture", "liteMonthly": "lt-month",
                 "liteAnnual": "lt-year", "fullMonthly": "fl-month", "fullAnnual": "fl-year"}
        stripe = {"checkout": True, "secretKey": "rk_live_fixture", "webhookSecret": "whsec_fixture",
                  "portalConfiguration": "bpc_fixture",
                  "prices": {"liteMonthly": "price_L1", "liteAnnual": "price_L2",
                             "fullMonthly": "price_F1", "fullAnnual": "price_F2"}}
        marketing = worker(fixture, "Marketing", '''
            (name="Account",service="Account"), (name="Dashboard",service="Dashboard"), (name="OgImage",service="deny"),
            (name="Api",service="deny"), (name="ASSETS",service="deny"),
            (name="JUNKYARD_READ_INGRESS",text="production"),
            (name="JUNKYARD_PRODUCTION_WRITES",text="true")''')
        dashboard = worker(fixture, "Dashboard", "")
        account = worker(fixture, "Account", f'''
            (name="PARALLEL_AUTH_SECRET",text="{signer}"),
            (name="PARALLEL_POLAR_SANDBOX_READ",text={json.dumps(json.dumps(polar))}),
            (name="JUNKYARD_STRIPE_BILLING",text={json.dumps(json.dumps(stripe))}),
            (name="JUNKYARD_PRODUCTION_WRITES",text="true"),
            (name="DatabaseConnection",hyperdrive=(designator="db",database="postgres",
             user={json.dumps(getpass.getuser())},password="fixture",scheme="postgresql"))''', outbound="providers")
        (fixture / "proxy.js").write_text("""export default {fetch(request, env) {
          const url = new URL(request.url);
          return env.Marketing.fetch(new Request("https://junkyardindex.com"+url.pathname+url.search,request));
        }}""")
        (fixture / "providers.js").write_text("""let purchased = false;
        let cancellationAttempts = 0;
        export default {async fetch(request) {
          const url = new URL(request.url);
          if (url.origin === "https://api.polar.sh") {
            if (request.headers.get("authorization") !== "Bearer fixture") return Response.error();
            if (url.pathname === "/v1/customer-sessions/" && request.method === "POST"
                && (await request.json()).external_customer_id === "polar-owner")
              return Response.json({customer_portal_url:"https://polar.sh/fixture"});
            if (request.method !== "GET") return Response.error();
            if (url.pathname === "/v1/customers/external/polar-owner/state")
              return Response.json({active_subscriptions:[{product_id:"lt-month"}]});
            if (url.pathname.endsWith("/state")) return Response.json({active_subscriptions:[]});
            if (url.pathname === "/v1/checkouts/") return Response.json({items:[]});
            if (url.pathname === "/v1/subscriptions/") return Response.json({items:[],pagination:{max_page:1}});
          }
          if (url.origin !== "https://api.stripe.com" ||
              request.headers.get("authorization") !== "Bearer rk_live_fixture") return Response.error();
          const form = new URLSearchParams(await request.text());
          const customer = "cus_fixture";
          if (url.pathname === "/v1/prices/price_F1" && request.method === "GET")
            return Response.json({id:"price_F1",active:true,livemode:true,currency:"usd",
              unit_amount:700,unit_amount_decimal:"700",tax_behavior:"exclusive",transform_quantity:null,
              billing_scheme:"per_unit",recurring:{interval:"month",interval_count:1,usage_type:"licensed"}});
          if (url.pathname === "/v1/customers") return Response.json({id:customer,livemode:true});
          if (url.pathname === "/v1/subscriptions/sub_fixture" && request.method === "DELETE" && purchased) {
            if (++cancellationAttempts === 1) return new Response(null,{status:503});
            purchased = false;
            return Response.json({id:"sub_fixture",customer,status:"canceled"});
          }
          if (url.pathname === "/v1/checkout/sessions" && request.method === "GET"
              && url.searchParams.get("customer") === customer && url.searchParams.get("status") === "open")
            return Response.json({has_more:false,data:[]});
          if (url.pathname === "/v1/subscriptions" && url.searchParams.get("customer") === customer)
            return Response.json({has_more:false,data:purchased ? [{
              id:"sub_fixture",customer,status:"active",cancel_at_period_end:false,
              items:{has_more:false,data:[{price:{id:"price_F1"},current_period_end:2100000000}]}
            }] : []});
          if (form.get("customer") !== customer) return Response.error();
          if (url.pathname === "/v1/checkout/sessions" && form.get("line_items[0][price]") === "price_F1") {
            purchased = true;
            return Response.json({url:"https://checkout.stripe.com/fixture"});
          }
          if (url.pathname === "/v1/billing_portal/sessions" && form.get("configuration") === "bpc_fixture")
            return Response.json({url:"https://billing.stripe.com/fixture"});
          return Response.error();
        }}""")
        config = fixture / "workers.capnp"
        config.write_text(f'''using Workerd = import "/workerd/workerd.capnp";
          const config :Workerd.Config = (services = [{marketing},{account},{dashboard},
            (name="proxy",worker=(compatibilityDate="2026-09-08",globalOutbound="deny",
              bindings=[(name="Marketing",service="Marketing")],
              modules=[(name="proxy.js",esModule=embed "proxy.js")])),
            (name="providers",worker=(compatibilityDate="2026-09-08",globalOutbound="deny",
              modules=[(name="providers.js",esModule=embed "providers.js")])),
            (name="deny",network=(allow=[])),
            (name="db",external=(address="unix:{database_socket}",tcp=()))],
            sockets=[(name="http",address="127.0.0.1:{port}",http=(),service="proxy")]);
        ''')
        with subprocess.Popen([str(workerd), "serve", str(config)], cwd=fixture) as server:
            try:
                wait_until_ready(server, port, "/api/dashboard/billing-overview")
                yield port
            finally:
                server.terminate()
                server.wait(timeout=10)
