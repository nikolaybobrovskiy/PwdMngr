import workerWasm from "../../generated/ak0/WorkerCore/WorkerCore.wasm";
import { loadWorkerCore, type WorkerCore } from "../../generated/ak0/WorkerCore/WorkerCore.ts";
import { createWorkerHandler } from "./app.ts";
import type { WorkerEnv } from "./types.ts";

// Pure stateless WASM core compiled ahead-of-time by Wrangler (`CompiledWasm` rule).
let cachedCorePromise: Promise<WorkerCore> | null = null;
function getWorkerCore(): Promise<WorkerCore> {
  if (!cachedCorePromise) {
    cachedCorePromise = loadWorkerCore(workerWasm);
  }
  return cachedCorePromise;
}

const handler = createWorkerHandler(getWorkerCore);

export default {
  async fetch(request: Request, env: WorkerEnv): Promise<Response> {
    const url = new URL(request.url);
    if (!url.pathname.startsWith("/api/") && env.ASSETS) {
      return env.ASSETS.fetch(request);
    }
    return handler(request, env);
  },
};
