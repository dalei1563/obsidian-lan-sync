// Single source of truth for the version shown by the CLI and admin console.
// tests/version.test.ts fails if this drifts from package.json, manifest.json,
// package-lock.json or the deployment scripts' pinned defaults.
export const VERSION = '0.6.13';
