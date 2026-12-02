using Workerd = import "/workerd/workerd.capnp";
const config :Workerd.Config = (services = [
  (name = "marketing", worker = (
    compatibilityDate = "2026-09-08", compatibilityFlags = ["nodejs_compat"],
    modules = [(name = "reader.mjs", esModule = embed "inventory-reader.mjs")],
    bindings = [(name = "Api", service = "api")])),
  (name = "api", worker = (
    compatibilityDate = "2026-09-08", compatibilityFlags = ["nodejs_compat"],
    modules = [(name = "api.js", esModule = embed "/api.js")],
    bindings = [
      (name = "PARALLEL_ORACLE_KEY", text = "0000000000000000000000000000000000000000000000000000000000000000"),
      (name = "DatabaseConnection", hyperdrive = (designator = "db", database = "postgres",
        user = "guest_reader", password = "fixture", scheme = "postgresql"))
    ])),
  (name = "db", external = (tcp = ())),
  (name = "internet", network = (allow = []))
]);
