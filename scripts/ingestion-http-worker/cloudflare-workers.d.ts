declare module "cloudflare:workers" {
  export class WorkerEntrypoint<Env = Record<string, unknown>> {
    protected readonly env: Env;
    fetch?(request: Request): Promise<Response> | Response;
  }
}
