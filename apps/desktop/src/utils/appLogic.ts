/**
 * Loader for the Rust `app-logic` crate (packages/app-logic), compiled to WebAssembly by
 * scripts/build-app-logic.mjs. Once loaded, its functions are synchronous.
 *
 * - The app calls `initAppLogic()` before rendering (main.tsx).
 * - Node tests preload it with `--import ./scripts/app-logic-node-init.mjs`.
 */
import init, * as wasm from '../wasm/app-logic/app_logic.js';

export { wasm as appLogic };

let loading: Promise<void> | null = null;

/** Fetches and instantiates the WebAssembly module once. */
export function initAppLogic(): Promise<void> {
  loading ??= init({ module_or_path: new URL('../wasm/app-logic/app_logic_bg.wasm', import.meta.url) }).then(
    () => undefined
  );
  return loading;
}

interface Envelope<T> {
  ok: boolean;
  value?: T;
  error?: string;
}

/** Unwraps the `{ ok, value | error }` JSON the Rust bridge returns; errors become `Error`s. */
export function unwrapAppLogic<T>(json: string): T {
  const result = JSON.parse(json) as Envelope<T>;
  if (!result.ok) throw new Error(result.error ?? 'Unknown error');
  return result.value as T;
}
