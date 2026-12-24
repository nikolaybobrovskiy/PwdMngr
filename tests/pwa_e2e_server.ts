import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { loadClientCore } from "../generated/ak0/ClientCore/ClientCore.ts";
import { registerFromInvite } from "../web/src/adapters/accountFlow.ts";
import { issueAdminInvite } from "../cli/owner_ops.ts";
import { loadWorkerCore } from "../generated/ak0/WorkerCore/WorkerCore.ts";
import { createWorkerHandler } from "../worker/src/app.ts";
import type { PrivacySafeLogEntry, WorkerEnv } from "../worker/src/types.ts";
import { SqliteD1Database } from "./helpers/sqlite_d1.ts";

/**
 * Single-origin local E2E server for real headless Chrome PWA verification:
 * - Serves production Vite build from web/dist/ with proper MIME types
 * - Serves live Worker API (/api/*) backed by real WorkerCore.wasm + in-memory SQLite D1
 * - Captures privacy-safe Worker logs for R5 canary leak assertions
 */

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const distDir = path.join(root, "web", "dist");
const migrationPath = path.join(root, "worker", "migrations", "0001_init.sql");
const workerWasmBytes = fs.readFileSync(
  path.join(root, "generated", "ak0", "WorkerCore", "WorkerCore.wasm"),
);

const MIME_TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".mjs": "application/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".wasm": "application/wasm",
  ".webmanifest": "application/manifest+json; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".ico": "image/x-icon",
};

async function readBody(req: http.IncomingMessage): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    chunks.push(typeof chunk === "string" ? Buffer.from(chunk) : chunk);
  }
  return Buffer.concat(chunks);
}

async function main(): Promise<void> {
  if (!fs.existsSync(path.join(distDir, "index.html"))) {
    console.error("Missing web/dist/index.html — run `npm --prefix web run build` first.");
    process.exit(1);
  }

  const workerCore = await loadWorkerCore(workerWasmBytes);
  const db = new SqliteD1Database(":memory:");
  db.applyMigrationFile(migrationPath);

  const capturedLogs: PrivacySafeLogEntry[] = [];
  const env: WorkerEnv = {
    DB: db,
    TICKET_HMAC_KEY: "synthetic-e2e-hmac-key-0123456789abcdef",
    MIN_SYNC_VERSION: "2",
    ALLOW_TEST_BOOTSTRAP: "true",
    CORS_ORIGIN: "*",
    logSink: (entry) => capturedLogs.push(entry),
  };

  const handler = createWorkerHandler(async () => workerCore);

  let seeded = false, breakPull = false;
  let nextBuild = false;
  let holdStatus = false;
  let resumeStatus: (() => void) | undefined;
  let peerUpdate: Request | undefined;
  const server = http.createServer(async (req, res) => {
    try {
      const host = req.headers.host ?? "127.0.0.1";
      const rawUrl = req.url ?? "/";
      const url = new URL(rawUrl, `http://${host}`);

      // Keep the browser online while a real worker request has no response.
      if (req.method === "POST" && url.pathname === "/__e2e/status" &&
          req.headers.origin === `http://localhost:${req.socket.localPort}`) {
        const action = url.searchParams.get("action");
        if (action === "hold") holdStatus = true;
        if (action === "peer-update" && resumeStatus && peerUpdate) {
          const update = peerUpdate;
          peerUpdate = undefined;
          if (!(await handler(update, env)).ok) throw new Error("fixture update failed");
        }
        if (action === "release") {
          holdStatus = false;
          resumeStatus?.();
        }
        res.writeHead(200, { "content-type": "application/json", "cache-control": "no-store" });
        res.end(JSON.stringify({ waiting: !!resumeStatus }));
        return;
      }
      if (holdStatus && url.pathname === "/api/status") {
        holdStatus = false;
        await new Promise<void>(resolve => {
          resumeStatus = resolve;
          res.once("close", resolve);
        });
        resumeStatus = undefined;
        if (res.destroyed) return;
      }

      // Exercise real service worker installation without overwriting build output.
      if (req.method === "POST" && url.pathname === "/__e2e/next-build" && seeded &&
          req.headers.origin === `http://localhost:${req.socket.localPort}`) {
        nextBuild = true;
        res.writeHead(204, { "cache-control": "no-store" });
        res.end();
        return;
      }

      if (req.method === "GET" && url.pathname === "/__e2e/logs") {
        res.writeHead(200, { "content-type": "application/json; charset=utf-8" });
        res.end(JSON.stringify({ logs: capturedLogs }));
        return;
      }

      if (req.method === "POST" && url.pathname === "/__e2e/shutdown") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ ok: true }));
        setImmediate(() => {
          server.close(() => {
            db.close();
            process.exit(0);
          });
        });
        return;
      }

      // Disposable loopback database only. Force a real interrupted first sync, not a mock worker reply.
      if (req.method === "POST" && url.pathname === "/__e2e/first-load" && !seeded &&
          req.headers.origin === `http://localhost:${req.socket.localPort}`) {
        seeded = true;
        const core = await loadClientCore(fs.readFileSync(path.join(root, "generated/ak0/ClientCore/ClientCore.wasm")));
        const username = "fixture_" + crypto.randomUUID().slice(0, 8);
        const password = "Aa1!" + crypto.randomUUID();
        const registered = await registerFromInvite({
          core, kdfWasmSource: fs.readFileSync(path.join(root, "generated/ak0/Kdf/ak0_wasm_kdf.wasm")),
          apiBaseUrl: url.origin, inviteToken: (await issueAdminInvite(db)).token,
          username, password, deviceLabel: "synthetic", kdfParams: { memoryKib: 256, iterations: 2, parallelism: 1 },
          fetchFn: (input, init) => handler(new Request(input, init), env),
        });
        if (!registered.ok) throw new Error("fixture registration failed");
        const s = registered.session;
        const note = (title: string, entryId = crypto.randomUUID()) => {
          const sealed = core.sealVaultEntry(s.vaultKeyB64, s.accountId, s.activeGeneration, entryId, "UpsertEntry",
            JSON.stringify({ schemaVersion: 1, entryType: "SimpleNote", title, favorite: false, simpleNote: { body: "" } }));
          if (!sealed.ok) throw new Error("fixture sealing failed");
          return { entryId, opId: crypto.randomUUID(), opKind: "UpsertEntry", generation: s.activeGeneration,
            editedAt: new Date().toISOString().replace(/\.\d{3}Z$/, "Z"), envelope: sealed.value };
        };
        const ops = [note("Fixture 1"), note("Fixture 2")];
        const push = (batch: typeof ops) => new Request(`${url.origin}/api/sync/push`, {
          method: "POST", headers: { authorization: `Bearer ${s.token}`, "content-type": "application/json" },
          body: JSON.stringify({ ops: batch }),
        });
        const pushed = await handler(push(ops), env);
        if (!pushed.ok) throw new Error("fixture push failed");
        peerUpdate = push([note("Fixture 2 updated", ops[1].entryId)]);
        breakPull = true;
        res.writeHead(200, { "content-type": "application/json", "cache-control": "no-store" });
        res.end(JSON.stringify({ username, password }));
        return;
      }
      if (breakPull && url.pathname === "/api/sync/changes") {
        url.searchParams.set("limit", "1");
        if (url.searchParams.get("afterSeq") === "1") {
          breakPull = false;
          res.writeHead(503, { "content-type": "application/json" });
          res.end(JSON.stringify({ code: "fixture_interrupted" }));
          return;
        }
      }

      if (url.pathname.startsWith("/api/")) {
        const bodyBuf =
          req.method === "GET" || req.method === "HEAD" ? undefined : await readBody(req);
        const headers = new Headers();
        for (const [k, v] of Object.entries(req.headers)) {
          if (typeof v === "string") headers.set(k, v);
          else if (Array.isArray(v)) headers.set(k, v.join(", "));
        }
        const webReq = new Request(url.toString(), {
          method: req.method ?? "GET",
          headers,
          ...(bodyBuf && bodyBuf.length > 0 ? { body: new Uint8Array(bodyBuf) } : {}),
        });
        const webResp = await handler(webReq, env);
        const outHeaders: Record<string, string> = {};
        webResp.headers.forEach((val, key) => {
          outHeaders[key] = val;
        });
        const outBuf = Buffer.from(await webResp.arrayBuffer());
        res.writeHead(webResp.status, outHeaders);
        res.end(outBuf);
        return;
      }

      // Serve static built SPA assets from web/dist/
      // Match Workers static assets: the HTML alias is a redirect, not a document.
      if (url.pathname === "/index.html") {
        res.writeHead(307, { location: "/", "cache-control": "no-store" });
        res.end();
        return;
      }
      const reqPath = url.pathname === "/" ? "/index.html" : url.pathname;
      const safeRel = path.normalize(decodeURIComponent(reqPath)).replace(/^(\.\.[/\\])+/, "");
      const fullPath = path.join(distDir, safeRel);
      if (!fullPath.startsWith(distDir) || !fs.existsSync(fullPath) || fs.statSync(fullPath).isDirectory()) {
        res.writeHead(404, { "content-type": "text/plain" });
        res.end("Not found");
        return;
      }

      const ext = path.extname(fullPath).toLowerCase();
      const mime = MIME_TYPES[ext] ?? "application/octet-stream";
      let fileBytes = fs.readFileSync(fullPath);
      if (nextBuild && (reqPath === "/sw.js" || reqPath === "/index.html")) {
        const body = fileBytes.toString("utf8").replace(
          /(pwdmngr-v2-|name="pwdmngr-build" content=")[a-f0-9]{12}/g, "$1ba5eba11cafe",
        );
        fileBytes = Buffer.from(body);
      }
      res.writeHead(200, {
        "content-type": mime,
        "cache-control": "no-store",
      });
      res.end(fileBytes);
    } catch (err) {
      res.writeHead(500, { "content-type": "text/plain" });
      res.end(err instanceof Error ? err.message : String(err));
    }
  });

  server.listen(0, "127.0.0.1", () => {
    const addr = server.address();
    if (!addr || typeof addr === "string") {
      console.error("Failed to bind ephemeral port");
      process.exit(1);
    }
    process.stdout.write(
      JSON.stringify({
        ready: true,
        port: addr.port,
        url: `http://localhost:${addr.port}`,
      }) + "\n",
    );
  });

  const cleanExit = () => {
    server.close(() => {
      db.close();
      process.exit(0);
    });
  };
  process.on("SIGINT", cleanExit);
  process.on("SIGTERM", cleanExit);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
