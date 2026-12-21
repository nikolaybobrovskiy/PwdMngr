/**
 * Disposable Argon2id v1.3 WASM KDF runner (A1, A38).
 * Instantiates a fresh WASM instance per call, zeroizes buffers in `finally`,
 * and drops the instance immediately so mobile Safari PWAs reclaim the 32-64 MiB
 * linear memory instead of retaining it for the lifetime of the session.
 */

export interface KdfParams {
  readonly memoryKib: number;
  readonly iterations: number;
  readonly parallelism: number;
  readonly outLen?: number;
}

interface RawKdfExports {
  readonly memory: WebAssembly.Memory;
  readonly ak0_kdf_alloc: (len: number) => number;
  readonly ak0_kdf_free_zeroize: (ptr: number, len: number) => void;
  readonly ak0_argon2id_derive: (
    pwdPtr: number,
    pwdLen: number,
    saltPtr: number,
    saltLen: number,
    mKib: number,
    tCost: number,
    pCost: number,
    outPtr: number,
    outLen: number,
  ) => number;
}

const enc = new TextEncoder();

export async function deriveArgon2idDisposable(
  kdfWasmSource: BufferSource | WebAssembly.Module,
  password: string,
  salt: Uint8Array,
  params: KdfParams,
): Promise<{ readonly key: Uint8Array; readonly durationMs: number; readonly peakMemoryBytes: number }> {
  const outLen = params.outLen ?? 32;
  const start = performance.now();
  const instantiated =
    kdfWasmSource instanceof WebAssembly.Module
      ? await WebAssembly.instantiate(kdfWasmSource, {})
      : (await WebAssembly.instantiate(kdfWasmSource, {})).instance;
  const exports = instantiated.exports as unknown as RawKdfExports;

  const pwdBytes = enc.encode(password);
  const pwdPtr = exports.ak0_kdf_alloc(pwdBytes.length);
  const saltPtr = exports.ak0_kdf_alloc(salt.length);
  const outPtr = exports.ak0_kdf_alloc(outLen);
  if (pwdPtr === 0 || saltPtr === 0 || outPtr === 0) {
    if (pwdPtr) exports.ak0_kdf_free_zeroize(pwdPtr, pwdBytes.length);
    if (saltPtr) exports.ak0_kdf_free_zeroize(saltPtr, salt.length);
    if (outPtr) exports.ak0_kdf_free_zeroize(outPtr, outLen);
    throw new Error("KDF WASM allocation failed");
  }

  try {
    new Uint8Array(exports.memory.buffer, pwdPtr, pwdBytes.length).set(pwdBytes);
    new Uint8Array(exports.memory.buffer, saltPtr, salt.length).set(salt);
    const rc = exports.ak0_argon2id_derive(
      pwdPtr,
      pwdBytes.length,
      saltPtr,
      salt.length,
      params.memoryKib,
      params.iterations,
      params.parallelism,
      outPtr,
      outLen,
    );
    if (rc !== 0) {
      throw new Error(`Argon2id KDF failed with code ${rc}`);
    }
    const key = new Uint8Array(exports.memory.buffer, outPtr, outLen).slice();
    const peakMemoryBytes = exports.memory.buffer.byteLength;
    return { key, durationMs: performance.now() - start, peakMemoryBytes };
  } finally {
    exports.ak0_kdf_free_zeroize(pwdPtr, pwdBytes.length);
    exports.ak0_kdf_free_zeroize(saltPtr, salt.length);
    exports.ak0_kdf_free_zeroize(outPtr, outLen);
    pwdBytes.fill(0);
  }
}
