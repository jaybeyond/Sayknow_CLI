// Bun's own spawn functions, captured before the env module can replace them.
// Import this before `../../src/env`.
export const nativeSpawn = Bun.spawn;
export const nativeSpawnSync = Bun.spawnSync;
