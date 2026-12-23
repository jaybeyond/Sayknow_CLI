/**
 * Give a child the live environment when a `Bun.spawn` or `Bun.spawnSync` call has no
 * `env`. `child_process.spawnSync`, `execSync` and `execFileSync` call `Bun.spawnSync`,
 * so they are covered too. An explicit `env` and all other options pass through.
 *
 * Bun 1.3.14 uses the environment it captured at launch instead, which still holds the
 * project `.env` values the env module removed since. The env module calls this once it
 * removed something. A `Worker` starts with Bun's own functions again, so an entry that
 * runs other people's code has to call it as well. Remove this once Bun reads the live
 * environment itself: `spawn-default-env.test.ts` fails when it does.
 */
export function followLiveEnv(): void {
	const useLiveEnv: ProxyHandler<typeof Bun.spawn | typeof Bun.spawnSync> = {
		apply(target, thisArg, args) {
			const optionsIndex = Array.isArray(args[0]) ? 1 : 0;
			if (args[optionsIndex]?.env === undefined) {
				args[optionsIndex] = { ...args[optionsIndex], env: process.env };
			}
			return Reflect.apply(target, thisArg, args);
		},
	};
	Object.assign(Bun, {
		spawn: new Proxy(Bun.spawn, useLiveEnv),
		spawnSync: new Proxy(Bun.spawnSync, useLiveEnv),
	});
}
