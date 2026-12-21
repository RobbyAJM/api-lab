/**
 * Node `--import` preload for tests: instantiates the app-logic WebAssembly module
 * synchronously so code under test can call it (see apps/desktop/src/utils/appLogic.ts).
 * Run `node scripts/build-app-logic.mjs` first.
 */
import fs from 'node:fs';
import { initSync } from '../apps/desktop/src/wasm/app-logic/app_logic.js';

const wasmUrl = new URL('../apps/desktop/src/wasm/app-logic/app_logic_bg.wasm', import.meta.url);
initSync({ module: fs.readFileSync(wasmUrl) });
