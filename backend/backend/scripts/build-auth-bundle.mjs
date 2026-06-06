// Bundles @privy-io/js-sdk-core into app/auth.bundle.js so the frontend does
// not depend on a CDN at runtime. Output is an IIFE that attaches the SDK to
// window.__PrivySdk. Re-run after upgrading @privy-io/js-sdk-core.
//
//   node backend/backend/scripts/build-auth-bundle.mjs
//   (or: cd backend/backend && npm run build:auth-bundle)

import { build } from 'esbuild';
import { fileURLToPath } from 'node:url';
import { dirname, resolve } from 'node:path';

const here = dirname(fileURLToPath(import.meta.url));
const backendDir = resolve(here, '..');
const repoRoot = resolve(backendDir, '..', '..');
const outFile = resolve(repoRoot, 'app', 'auth.bundle.js');

const entryContents = `
import Privy, {
  LocalStorage,
  InMemoryCache,
  PrivyApiError,
  PrivyClientError,
} from '@privy-io/js-sdk-core';

const sdk = { Privy, LocalStorage, InMemoryCache, PrivyApiError, PrivyClientError };
sdk.default = Privy;
(globalThis).__PrivySdk = sdk;
`;

await build({
  stdin: {
    contents: entryContents,
    resolveDir: backendDir,
    sourcefile: 'auth-bundle-entry.mjs',
    loader: 'js',
  },
  bundle: true,
  format: 'iife',
  platform: 'browser',
  target: ['es2020'],
  outfile: outFile,
  minify: true,
  sourcemap: false,
  legalComments: 'none',
  logLevel: 'info',
});

console.log('Bundled →', outFile);
