import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const pin = JSON.parse(fs.readFileSync(path.join(root, "ak0.pin.json"), "utf8"));
const ak0Repo = path.resolve(root, pin.repo);
const ak0Py = path.join(ak0Repo, "ak0.py");

// Enforce pinned AK0 compiler revision (A2)
const actualCommit = execFileSync("git", ["-C", ak0Repo, "rev-parse", "HEAD"], {
  encoding: "utf8",
}).trim();
if (actualCommit !== pin.commit) {
  throw new Error(
    `AK0 compiler pin mismatch: expected ${pin.commit} (${pin.shortCommit}), got ${actualCommit}`,
  );
}

const outRoot = path.join(root, "generated", "ak0");
fs.rmSync(outRoot, { recursive: true, force: true });
fs.mkdirSync(outRoot, { recursive: true });

const targets = [
  { src: path.join(root, "ak0", "client_core.ak0"), name: "ClientCore" },
  { src: path.join(root, "ak0", "worker_core.ak0"), name: "WorkerCore" },
];

for (const t of targets) {
  const targetDir = path.join(outRoot, t.name);
  const stdout = execFileSync(
    "python",
    [
      "-B",
      ak0Py,
      "export",
      t.src,
      "--language",
      pin.language ?? "AK0/0.4",
      "--target",
      "wasm-data",
      "--name",
      t.name,
      "-o",
      targetDir,
    ],
    { encoding: "utf8", cwd: ak0Repo },
  );
  const manifest = JSON.parse(stdout);
  if (!manifest.ok) {
    throw new Error(`AK0 export failed for ${t.name}: ${stdout}`);
  }
  if (pin.language && manifest.language !== pin.language) {
    throw new Error(
      `AK0 language mismatch for ${t.name}: expected ${pin.language}, got ${manifest.language}`,
    );
  }
  const wasmBytes = fs.readFileSync(path.join(targetDir, manifest.wasm_file));
  const gzBytes = zlib.gzipSync(wasmBytes);
  console.log(
    `[ak0:${manifest.language}] ${t.name}: ${wasmBytes.length} B raw, ${gzBytes.length} B gzip (${manifest.exports.length} exports, sha256=${manifest.wasm_sha256.slice(0, 12)})`,
  );
}

// Copy disposable Argon2id KDF WASM artifact
const kdfSrc = path.resolve(root, pin.kdfWasm);
if (!fs.existsSync(kdfSrc)) {
  execFileSync(
    "cargo",
    [
      "build",
      "--manifest-path",
      path.join(ak0Repo, "runtime_wasm", "Cargo.toml"),
      "--release",
      "--target",
      "wasm32-unknown-unknown",
      "-p",
      "ak0_wasm_kdf",
    ],
    { stdio: "inherit" },
  );
}
const kdfDir = path.join(outRoot, "Kdf");
fs.mkdirSync(kdfDir, { recursive: true });
fs.copyFileSync(kdfSrc, path.join(kdfDir, "ak0_wasm_kdf.wasm"));
const kdfBytes = fs.readFileSync(path.join(kdfDir, "ak0_wasm_kdf.wasm"));
console.log(
  `[ak0] Kdf: ${kdfBytes.length} B raw, ${zlib.gzipSync(kdfBytes).length} B gzip`,
);
