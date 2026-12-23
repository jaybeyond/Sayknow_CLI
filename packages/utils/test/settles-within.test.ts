import { expect, it } from "bun:test";
import { settlesWithin } from "../src/async";

it("tells settled work from work that takes too long", async () => {
	expect(await settlesWithin(Promise.resolve(1), 1_000)).toBe(true);
	expect(await settlesWithin(Promise.reject(new Error("failed")), 1_000)).toBe(true);
	expect(await settlesWithin(Promise.withResolvers().promise, 5)).toBe(false);
});

it("does not keep the process alive after the work is done", async () => {
	const source = `import { settlesWithin } from ${JSON.stringify(import.meta.resolve("../src/async"))}; await settlesWithin(Promise.resolve(), 60_000);`;
	const child = Bun.spawn([process.execPath, "-e", source], { stdout: "ignore", stderr: "inherit", timeout: 20_000 });
	expect(await child.exited).toBe(0);
});
