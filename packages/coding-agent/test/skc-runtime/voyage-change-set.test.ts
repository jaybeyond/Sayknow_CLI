import { describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import {
	captureVoyageBoundarySnapshot,
	parseGitNameStatus,
	resolveGitBase,
	spawnText,
} from "@sayknow-cli/coding-agent/skc-runtime/voyage-change-set";

describe("voyage change-set extraction", () => {
	it("preserves rename paths and categories", () => {
		expect(parseGitNameStatus("R100\told.ts\tpackages/coding-agent/src/tools/computer.ts\n")).toEqual([
			{
				path: "packages/coding-agent/src/tools/computer.ts",
				oldPath: "old.ts",
				status: "renamed",
				category: "tool",
			},
		]);
	});
});

async function fixtureGit(root: string, ...args: string[]): Promise<string> {
	const result = await spawnText(
		["git", "-c", "user.name=SKC Test", "-c", "user.email=test@example.invalid", ...args],
		{ cwd: root },
	);
	if (!result.ok) throw new Error(`git ${args.join(" ")} failed: ${result.stderr}`);
	return result.stdout.trim();
}

async function commitFixtureFile(root: string, name: string): Promise<void> {
	await Bun.write(path.join(root, name), `${name}\n`);
	await fixtureGit(root, "add", name);
	await fixtureGit(root, "commit", "-m", name);
}
async function fixtureHead(root: string): Promise<string> {
	return fixtureGit(root, "rev-parse", "HEAD");
}

async function withRepository(initialBranch: string, run: (root: string) => Promise<void>): Promise<void> {
	const root = await fs.mkdtemp(path.join(os.tmpdir(), "voyage-integration-base-"));
	try {
		await fixtureGit(root, "init", `--initial-branch=${initialBranch}`);
		await commitFixtureFile(root, "baseline.txt");
		await run(root);
	} finally {
		await fs.rm(root, { recursive: true, force: true });
	}
}

describe("voyage Git integration base resolution", () => {
	it("recognizes a develop integration branch", async () => {
		await withRepository("develop", async root => {
			await fixtureGit(root, "checkout", "-b", "feature");
			await commitFixtureFile(root, "feature.txt");
			expect(await resolveGitBase(root)).toBe("develop");
		});
	});

	for (const checkedOut of ["develop", "dev", "main"]) {
		it(`does not pick the checked-out ${checkedOut} as its own base`, async () => {
			await withRepository(checkedOut, async root => {
				// A distinct ancestor ref; the checked-out branch itself is always 0 ahead.
				await fixtureGit(root, "branch", "master");
				await commitFixtureFile(root, "change.txt");
				expect(await resolveGitBase(root)).toBe("master");
			});
		});
	}
});
describe("voyage boundary snapshots", () => {
	it("excludes only untracked session-owned runtime state without ignore rules", async () => {
		await withRepository("main", async root => {
			await fs.mkdir(path.join(root, ".skc"), { recursive: true });
			await Bun.write(path.join(root, ".skc", "settings.json"), "tracked settings\n");
			await fixtureGit(root, "add", ".skc/settings.json");
			await fixtureGit(root, "commit", "-m", "track product skc settings");
			const head = await fixtureHead(root);

			await fs.mkdir(path.join(root, ".skc", "_session-run", "voyage"), { recursive: true });
			await fs.mkdir(path.join(root, ".skc", "_session-run", "locks"), { recursive: true });
			await Bun.write(path.join(root, ".skc", "_session-run", "voyage", "goals.json"), "{}\n");
			await Bun.write(path.join(root, ".skc", "_session-run", "locks", "voyage.lock"), "123\n");
			await Bun.write(path.join(root, ".skc", "_session-run", ".session-activity.json"), "{}\n");
			await Bun.write(path.join(root, ".skc", "notes.md"), "user note\n");
			await fs.mkdir(path.join(root, "test"), { recursive: true });
			await Bun.write(path.join(root, "test", "fixture.test.ts"), "export {};\n");
			await fs.mkdir(path.join(root, "config"), { recursive: true });
			await Bun.write(path.join(root, "config", "local.json"), "{}\n");
			await fs.mkdir(path.join(root, "deps"), { recursive: true });
			await Bun.write(path.join(root, "deps", "local.ts"), "export {};\n");
			await Bun.write(path.join(root, ".skc", "settings.json"), "changed tracked settings\n");

			const snapshot = await captureVoyageBoundarySnapshot(root, {
				baseOid: head,
				runStartHeadOid: head,
				objectFormat: "sha1",
			});
			expect(snapshot.records.map(record => record.path)).toEqual(
				expect.arrayContaining([
					".skc/settings.json",
					".skc/notes.md",
					"test/fixture.test.ts",
					"config/local.json",
					"deps/local.ts",
				]),
			);
			expect(snapshot.records.map(record => record.path)).not.toContain(".skc/_session-run/voyage/goals.json");
			expect(snapshot.records.map(record => record.path)).not.toContain(".skc/_session-run/locks/voyage.lock");
			expect(snapshot.changedPaths).not.toContain(".skc/_session-run/.session-activity.json");
			expect(snapshot.changedPaths).toEqual(
				expect.arrayContaining([
					".skc/settings.json",
					".skc/notes.md",
					"test/fixture.test.ts",
					"config/local.json",
					"deps/local.ts",
				]),
			);
		});
	});

	it("preserves tracked runtime-shaped paths and accepts an untouched index", async () => {
		await withRepository("main", async root => {
			await fs.mkdir(path.join(root, ".skc", "_session-product", "voyage"), { recursive: true });
			await Bun.write(path.join(root, ".skc", "_session-product", "voyage", "product.json"), "product\n");
			await fixtureGit(root, "add", ".skc/_session-product/voyage/product.json");
			await fixtureGit(root, "commit", "-m", "track product path");
			const head = await fixtureHead(root);
			await Bun.write(path.join(root, ".skc", "_session-product", "voyage", "product.json"), "changed product\n");

			const snapshot = await captureVoyageBoundarySnapshot(root, {
				baseOid: head,
				runStartHeadOid: head,
				objectFormat: "sha1",
			});
			expect(snapshot.records).toEqual(
				expect.arrayContaining([
					expect.objectContaining({
						path: ".skc/_session-product/voyage/product.json",
						kind: "tracked",
					}),
				]),
			);
		});
	});

	it("hashes staged and unstaged states independently", async () => {
		await withRepository("main", async root => {
			const head = await fixtureHead(root);
			await Bun.write(path.join(root, "baseline.txt"), "staged change\n");
			await fixtureGit(root, "add", "baseline.txt");
			const staged = await captureVoyageBoundarySnapshot(root, {
				baseOid: head,
				runStartHeadOid: head,
				objectFormat: "sha1",
			});

			await fixtureGit(root, "reset", "HEAD", "--", "baseline.txt");
			const unstaged = await captureVoyageBoundarySnapshot(root, {
				baseOid: head,
				runStartHeadOid: head,
				objectFormat: "sha1",
			});

			expect(staged.records.find(record => record.path === "baseline.txt")?.indexOid).not.toBe(
				unstaged.records.find(record => record.path === "baseline.txt")?.indexOid,
			);
			expect(staged.sourceHash).not.toBe(unstaged.sourceHash);
			expect(staged.indexDigest).not.toBe(unstaged.indexDigest);
		});
	});
});
