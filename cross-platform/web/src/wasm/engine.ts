/**
 * Single entry point to the ink engine. Every engine call in the app goes through the
 * `InkEngineApi` returned here — never through `fallbackEngine.ts` or `pkg/` directly.
 *
 * Resolution order:
 *  1. The compiled Rust package `src/wasm/pkg/` (`npm run build:wasm`: wasm-pack `--target web`
 *     output of `crates/sumink-wasm`), wrapped by `wasmAdapter.ts`.
 *  2. Emergency only: the TypeScript dev bridge (`fallbackEngine.ts`), used when the package is
 *     missing (not built yet) or cannot be instantiated in this environment. The status bar then
 *     shows the 「兼容模式」 chip, and 设置 → 关于与诊断 the reason (`fallbackReason`).
 *
 * `import.meta.glob` resolves at build time, so the app builds whether or not `pkg/` exists.
 */
import type { InkEngineApi } from './contract';
import { createWasmEngine, type SuminkWasmBindings } from './wasmAdapter';

export type EngineKind = 'wasm' | 'fallback';

export interface LoadedEngine {
  engine: InkEngineApi;
  kind: EngineKind;
  /** Why the WASM package was not used (missing, failed to initialise…); undefined when it was. */
  fallbackReason?: string;
}

/** The wasm-pack (`--target web`) module: raw bindings plus its two initialisers. */
export interface WasmPackModule extends SuminkWasmBindings {
  /** Async init; without arguments fetches `sumink_wasm_bg.wasm` next to the module. */
  default: (input?: { module_or_path: unknown }) => Promise<unknown>;
  /** Synchronous init from already-loaded bytes or a compiled `WebAssembly.Module`. */
  initSync: (input: { module: BufferSource | WebAssembly.Module }) => unknown;
}

const PKG_ENTRY = './pkg/sumink_wasm.js';
const wasmPackages = import.meta.glob<WasmPackModule>('./pkg/sumink_wasm.js');

async function importWasmPackage(): Promise<WasmPackModule> {
  const loader = wasmPackages[PKG_ENTRY];
  if (!loader) throw new Error('wasm package not built (run `npm run build:wasm`; src/wasm/pkg missing)');
  return loader();
}

/** Browser path: fetch + instantiate the `.wasm` shipped beside the module. */
async function loadWasm(): Promise<LoadedEngine | string> {
  try {
    const mod = await importWasmPackage();
    await mod.default();
    return { engine: createWasmEngine(mod), kind: 'wasm' };
  } catch (error) {
    return `wasm init failed: ${error instanceof Error ? error.message : String(error)}`;
  }
}

/**
 * Instantiates the compiled package from raw `.wasm` bytes (no fetch), e.g. in Node / Vitest:
 * `loadWasmEngineFromBytes(readFileSync('src/wasm/pkg/sumink_wasm_bg.wasm'))`.
 */
export async function loadWasmEngineFromBytes(bytes: BufferSource): Promise<InkEngineApi> {
  const mod = await importWasmPackage();
  mod.initSync({ module: bytes });
  return createWasmEngine(mod);
}

let pending: Promise<LoadedEngine> | null = null;

/** Loads the engine once; later calls share the same promise. */
export function loadInkEngineWithInfo(): Promise<LoadedEngine> {
  if (!pending) {
    pending = (async () => {
      const wasm = await loadWasm();
      if (typeof wasm !== 'string') return wasm;
      console.warn(`[sumink] Rust/WASM core unavailable, using the TypeScript dev engine: ${wasm}`);
      // Lazy chunk: the dev bridge is only downloaded when the WASM core cannot be used.
      const { createFallbackEngine } = await import('./fallbackEngine');
      return { engine: createFallbackEngine(), kind: 'fallback', fallbackReason: wasm };
    })();
  }
  return pending;
}

export async function loadInkEngine(): Promise<InkEngineApi> {
  return (await loadInkEngineWithInfo()).engine;
}
