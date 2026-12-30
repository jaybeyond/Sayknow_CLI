import { afterEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { buildDocsIndexOutput, checkLivePublicVersionSync, checkPublicVersionSync, parsePublicVersionSyncCli } from "./check-public-version-sync";
import { BINARY_MANIFEST_FILE, BINARY_SHA256_FILE, formatSha256Sums, RELEASE_BINARY_NAMES, type ReleaseBinariesManifest } from "./release-binaries-manifest";

const tempRoots: string[] = [];

async function createRepo(files: Record<string, string>): Promise<string> {
	const root = await fs.mkdtemp(path.join(os.tmpdir(), "skc-public-version-sync-"));
	tempRoots.push(root);
	for (const [relativePath, content] of Object.entries(files)) {
		const filePath = path.join(root, relativePath);
		await fs.mkdir(path.dirname(filePath), { recursive: true });
		await Bun.write(filePath, content);
	}
	return root;
}

function rootPackage(version = "1.2.3"): string {
	return JSON.stringify(
		{
			workspaces: {
				catalog: {
					"@sayknow-cli/coding-agent": version,
					"sayknow-cli": version,
				},
			},
		},
		null,
		"\t",
	);
}

function packageJson(name: string, version = "1.2.3", homepage = "https://sayknow-cli.com"): string {
	return JSON.stringify({ name, version, homepage }, null, "\t");
}

async function addGeneratedDocsIndex(root: string): Promise<void> {
	const outputPath = path.join(root, "packages/coding-agent/src/internal-urls/docs-index.generated.ts");
	await fs.mkdir(path.dirname(outputPath), { recursive: true });
	await Bun.write(outputPath, await buildDocsIndexOutput(root));
}
const SOURCE_SHA = "a".repeat(40);
const DIFFERENT_SOURCE_SHA = "e".repeat(40);
const GIT_API = "https://api.github.com/repos/jaybeyond/Sayknow_CLI/git";

const LATEST_RELEASE_API = "https://api.github.com/repos/jaybeyond/Sayknow_CLI/releases/latest";
const RELEASE_LIST_API = "https://api.github.com/repos/jaybeyond/Sayknow_CLI/releases?per_page=100";
const RELEASE_LIST_PAGE_TWO_API = "https://api.github.com/repos/jaybeyond/Sayknow_CLI/releases?per_page=100&page=2";
const TAG_API = `${GIT_API}/ref/tags/v1.2.3`;

const RELEASE_STATE_URL = "https://sayknow-cli.com/release-sync.json";
const RELEASE_URL = "https://github.com/jaybeyond/Sayknow_CLI/releases/tag/v1.2.3";
const BINARY_MANIFEST_ASSET_URL = `https://assets.example/${BINARY_MANIFEST_FILE}`;
const BINARY_SHA256_ASSET_URL = `https://assets.example/${BINARY_SHA256_FILE}`;

type MockFetchResponse = Response | string | Record<string, unknown> | unknown[];

function stableRelease(assets?: Array<{ name: string; browser_download_url: string }>): Record<string, unknown> {
	return {
		id: 123,
		tag_name: "v1.2.3",
		draft: false,
		prerelease: false,
		published_at: "2026-07-12T04:00:25.000Z",
		html_url: RELEASE_URL,
		assets: assets ?? [
			{ name: "skc-linux-x64", browser_download_url: "https://assets.example/skc-linux-x64" },
			{ name: "skc-linux-arm64", browser_download_url: "https://assets.example/skc-linux-arm64" },
			{ name: "skc-darwin-arm64", browser_download_url: "https://assets.example/skc-darwin-arm64" },
			{ name: "skc-darwin-x64", browser_download_url: "https://assets.example/skc-darwin-x64" },
			{ name: "skc-windows-x64.exe", browser_download_url: "https://assets.example/skc-windows-x64.exe" },
			{ name: BINARY_MANIFEST_FILE, browser_download_url: BINARY_MANIFEST_ASSET_URL },
			{ name: BINARY_SHA256_FILE, browser_download_url: BINARY_SHA256_ASSET_URL },
		],
	};
}

function releaseState(version = "1.2.3", changelogPath = "packages/coding-agent/CHANGELOG.md", sourceCommit = SOURCE_SHA): string {
	return `${JSON.stringify(
		{
			generated_content_sha256: "b".repeat(64),
			release: {
				id: 123,
				published_at: "2026-07-12T04:00:25Z",
				tag: `v${version}`,
				url: `https://github.com/jaybeyond/Sayknow_CLI/releases/tag/v${version}`,
				version,
			},
			schema_version: 1,
			source: {
				changelog_path: changelogPath,
				commit_sha: sourceCommit,
				repository: "jaybeyond/Sayknow_CLI",
			},
		},
		null,
		2,
	)}\n`;
}

function binaryEvidence(tag = "v1.2.3", version = "1.2.3"): { manifest: string; sha256: string } {
	const manifest: ReleaseBinariesManifest = {
		schema: "sayknow-release-binaries-v1",
		schema_version: 1,
		release_version: version,
		tag,
		binaries: RELEASE_BINARY_NAMES.map((name, index) => ({
			name,
			sha256: String(index + 1).repeat(64),
			size: 1024 + index,
		})),
	};
	return {
		manifest: `${JSON.stringify(manifest, null, 2)}\n`,
		sha256: formatSha256Sums(manifest),
	};
}

function liveResponses(
	release: Record<string, unknown>,
	state: string,
	evidence = binaryEvidence(typeof release.tag_name === "string" ? release.tag_name : "v1.2.3"),
): Record<string, MockFetchResponse> {
	return {
		[LATEST_RELEASE_API]: release,
		[TAG_API]: { object: { sha: SOURCE_SHA, type: "commit" } },
		[BINARY_MANIFEST_ASSET_URL]: evidence.manifest,
		[BINARY_SHA256_ASSET_URL]: evidence.sha256,
		[RELEASE_STATE_URL]: state,
	};
}

function mockFetch(
	responses: Record<string, MockFetchResponse>,
	observedSignals?: AbortSignal[],
	observedUrls?: string[],
): (input: string | URL, init?: RequestInit) => Promise<Response> {
	return async (input, init) => {
		if (init?.signal != null) observedSignals?.push(init.signal);
		observedUrls?.push(String(input));
		const response = responses[String(input)];
		if (response === undefined) return new Response("not found", { status: 404 });
		if (response instanceof Response) return response;
		return new Response(typeof response === "string" ? response : JSON.stringify(response));
	};
}



afterEach(async () => {
	await Promise.all(tempRoots.splice(0).map(root => fs.rm(root, { force: true, recursive: true })));
});

describe("public docs/site/version sync guard", () => {
	test("passes when package versions, homepage metadata, marketing docs, and generated docs index match", async () => {
		const root = await createRepo({
			"package.json": rootPackage(),
			"packages/coding-agent/package.json": packageJson("@sayknow-cli/coding-agent"),
			"packages/sayknow-cli/package.json": packageJson("sayknow-cli"),
			"README.md": "# Sayknow-CLI\n\n## Recent highlights\n",
			"docs/sdk.md": "# SDK\n\nCurrent docs.\n",
		});
		await addGeneratedDocsIndex(root);

		await expect(checkPublicVersionSync(root)).resolves.toEqual([]);
	});
	test("fails closed on a symlink-loop filesystem error", async () => {
		const root = await createRepo({
			"package.json": rootPackage(),
			"packages/loop/.keep": "",
		});
		await fs.symlink("package.json", path.join(root, "packages/loop/package.json"));

		await expect(checkPublicVersionSync(root)).rejects.toMatchObject({ code: "ELOOP" });
	});

	test("fails on package, catalog, homepage, stale marketing, and generated docs drift", async () => {
		const root = await createRepo({
			"package.json": rootPackage("1.2.3"),
			"packages/coding-agent/package.json": packageJson("@sayknow-cli/coding-agent", "1.2.3"),
			"packages/sayknow-cli/package.json": packageJson("sayknow-cli", "1.2.2", "https://example.invalid"),
			"README.md": "# Sayknow-CLI\n\n## New in 1.2.2\n",
			"docs/sdk.md": "# SDK\n",
			"packages/coding-agent/src/internal-urls/docs-index.generated.ts": "stale\n",
		});

		const violations = await checkPublicVersionSync(root);
		expect(violations.some(violation => violation.path === "packages/sayknow-cli/package.json" && violation.message.includes("version 1.2.2"))).toBe(true);
		expect(violations.some(violation => violation.path === "packages/sayknow-cli/package.json" && violation.message.includes("homepage"))).toBe(true);
		expect(violations.some(violation => violation.path === "package.json" && violation.message.includes("catalog sayknow-cli"))).toBe(true);
		expect(violations.some(violation => violation.path === "README.md" && violation.message.includes("Visible marketing version 1.2.2"))).toBe(true);
		expect(violations.some(violation => violation.path.includes("docs-index.generated.ts") && violation.message.includes("stale"))).toBe(true);
	});

	test("live check executes the production final-evidence validator against canonical deployed release state", async () => {
		const responses = liveResponses(stableRelease(), releaseState());

		await expect(checkLivePublicVersionSync("unused", mockFetch(responses), 50)).resolves.toEqual([]);
	});
	test("a consistent earlier public release cannot verify a new release", async () => {
		const responses = liveResponses(stableRelease(), releaseState());
		const violations = await checkLivePublicVersionSync("unused", mockFetch(responses), 50, {
			tag: "sayknow-v9.9.9", commit: "f".repeat(40),
		});
		expect(violations).toEqual([{ path: LATEST_RELEASE_API, message: "Public release does not match the requested release tag and commit." }]);
	});
	test("public validator CLI accepts only the explicit live mode", () => {
		expect(parsePublicVersionSyncCli([])).toEqual({ live: false });
		expect(parsePublicVersionSyncCli(["--live"])).toEqual({ live: true });
		expect(() => parsePublicVersionSyncCli(["--live", "extra"])).toThrow("Usage:");
	});

	test("live check validates binary checksums against the manifest without querying npm", async () => {
		const evidence = binaryEvidence();
		const responses = liveResponses(stableRelease(), releaseState(), {
			manifest: evidence.manifest,
			sha256: `${"0".repeat(64)}  skc-linux-x64\n`,
		});

		const violations = await checkLivePublicVersionSync("unused", mockFetch(responses), 50);
		expect(violations).toEqual([
			{
				path: LATEST_RELEASE_API,
				message: "Latest stable source release has invalid binary integrity evidence: Binary SHA-256 checksum asset does not match the binary manifest.",
			},
		]);
	});
	test("live check accepts the fork's sayknow-v release tag as a stable release", async () => {
		const forkTag = "sayknow-v1.2.3";
		const forkUrl = `https://github.com/jaybeyond/Sayknow_CLI/releases/tag/${forkTag}`;
		const forkRelease = { ...stableRelease(), tag_name: forkTag, html_url: forkUrl };
		const state = JSON.parse(releaseState()) as {
			release: { tag: string; url: string };
		};
		state.release.tag = forkTag;
		state.release.url = forkUrl;
		const responses = liveResponses(forkRelease, `${JSON.stringify(state, null, 2)}\n`);
		responses[`${GIT_API}/ref/tags/${forkTag}`] = { object: { sha: SOURCE_SHA, type: "commit" } };

		await expect(checkLivePublicVersionSync("unused", mockFetch(responses), 50)).resolves.toEqual([]);
	});
	test("uses /releases/latest authority and ignores out-of-order paginated release lists", async () => {
		const responses = liveResponses(stableRelease(), releaseState());
		responses[RELEASE_LIST_API] = [
			{ ...stableRelease(), id: 124, published_at: "2026-07-13T04:00:25.000Z", tag_name: "v1.2.4" },
		];
		responses[RELEASE_LIST_PAGE_TWO_API] = [
			{ ...stableRelease(), id: 125, published_at: "2026-07-11T04:00:25.000Z", tag_name: "v1.2.5" },
		];
		const requestedUrls: string[] = [];

		await expect(checkLivePublicVersionSync("unused", mockFetch(responses, undefined, requestedUrls), 50)).resolves.toEqual([]);

		expect(requestedUrls[0]).toBe(LATEST_RELEASE_API);
		expect(requestedUrls).not.toContain(RELEASE_LIST_API);
		expect(requestedUrls).not.toContain(RELEASE_LIST_PAGE_TWO_API);
	});

	test("live check rejects draft or prerelease values from the latest-release authority", async () => {
		const responses = liveResponses({ ...stableRelease(), draft: true, prerelease: true }, releaseState());

		await expect(checkLivePublicVersionSync("unused", mockFetch(responses), 50)).resolves.toEqual([
			{
				path: LATEST_RELEASE_API,
				message: "Latest source release v1.2.3 must be published and non-prerelease.",
			},
		]);
	});

	test("live check peels an annotated release tag to its commit", async () => {
		const annotatedTagSha = "b".repeat(40);
		const responses = liveResponses(stableRelease(), releaseState());
		responses[TAG_API] = { object: { sha: annotatedTagSha, type: "tag" } };
		responses[`${GIT_API}/tags/${annotatedTagSha}`] = { object: { sha: SOURCE_SHA, type: "commit" } };

		await expect(checkLivePublicVersionSync("unused", mockFetch(responses), 50)).resolves.toEqual([]);
	});

	test("live check bounds annotated-tag peeling at four object lookups", async () => {
		const tagObjectShas = [
			"b".repeat(40),
			"c".repeat(40),
			"d".repeat(40),
			"e".repeat(40),
			"f".repeat(40),
		] as const;
		const responses = liveResponses(stableRelease(), releaseState());
		responses[TAG_API] = { object: { sha: tagObjectShas[0], type: "tag" } };
		responses[`${GIT_API}/tags/${tagObjectShas[0]}`] = { object: { sha: tagObjectShas[1], type: "tag" } };
		responses[`${GIT_API}/tags/${tagObjectShas[1]}`] = { object: { sha: tagObjectShas[2], type: "tag" } };
		responses[`${GIT_API}/tags/${tagObjectShas[2]}`] = { object: { sha: tagObjectShas[3], type: "tag" } };
		responses[`${GIT_API}/tags/${tagObjectShas[3]}`] = { object: { sha: tagObjectShas[4], type: "tag" } };
		const requestedUrls: string[] = [];

		await expect(checkLivePublicVersionSync("unused", mockFetch(responses, undefined, requestedUrls), 50)).resolves.toEqual([
			{
				path: GIT_API,
				message: "Tag v1.2.3 did not peel to a commit within four annotated-tag hops.",
			},
		]);
		expect(requestedUrls).toEqual([
			LATEST_RELEASE_API,
			TAG_API,
			`${GIT_API}/tags/${tagObjectShas[0]}`,
			`${GIT_API}/tags/${tagObjectShas[1]}`,
			`${GIT_API}/tags/${tagObjectShas[2]}`,
			`${GIT_API}/tags/${tagObjectShas[3]}`,
		]);
	});

	test("live check reports annotated-tag object lookup failures", async () => {
		const annotatedTagSha = "b".repeat(40);
		const responses = liveResponses(stableRelease(), releaseState());
		responses[TAG_API] = { object: { sha: annotatedTagSha, type: "tag" } };
		responses[`${GIT_API}/tags/${annotatedTagSha}`] = new Response("unavailable", { status: 503 });

		await expect(checkLivePublicVersionSync("unused", mockFetch(responses), 50)).resolves.toEqual([
			{
				path: GIT_API,
				message: "Annotated tag v1.2.3 lookup returned HTTP 503.",
			},
		]);
	});

	test("live check sends bounded timeout signals to every release and deployed-state request", async () => {
		const signals: AbortSignal[] = [];
		const responses = liveResponses(stableRelease(), releaseState());

		await expect(checkLivePublicVersionSync("unused", mockFetch(responses, signals), 50)).resolves.toEqual([]);
		expect(signals).toHaveLength(5);
		for (const signal of signals) expect(signal).toBeInstanceOf(AbortSignal);
	});

	test("live check fails when explicit deployed release state is stale", async () => {
		const responses = liveResponses(stableRelease(), releaseState("1.2.2"));

		await expect(checkLivePublicVersionSync("unused", mockFetch(responses), 50)).resolves.toEqual([
			{
				path: RELEASE_STATE_URL,
				message: "Deployed release tag v1.2.2 does not match latest complete release v1.2.3.",
			},
		]);
	});

	test("live check rejects a valid deployed source commit that differs from the peeled release commit", async () => {
		const responses = liveResponses(stableRelease(), releaseState(undefined, undefined, DIFFERENT_SOURCE_SHA));

		await expect(checkLivePublicVersionSync("unused", mockFetch(responses), 50)).resolves.toEqual([
			{
				path: RELEASE_STATE_URL,
				message: "Deployed source commit does not match the latest complete release tag's peeled commit.",
			},
		]);
	});

	test("live check compares the deployed source changelog path with the canonical release path", async () => {
		const responses = liveResponses(stableRelease(), releaseState(undefined, "CHANGELOG.md"));

		await expect(checkLivePublicVersionSync("unused", mockFetch(responses), 50)).resolves.toEqual([
			{
				path: RELEASE_STATE_URL,
				message: "Deployed source changelog path CHANGELOG.md does not match canonical packages/coding-agent/CHANGELOG.md.",
			},
		]);
	});

	test("live check names an HTML page served as the deployed release state without echoing its body", async () => {
		const responses = liveResponses(stableRelease(), "\n<!DOCTYPE html>\n<html><title>Parked Domain name</title></html>\n");

		await expect(checkLivePublicVersionSync("unused", mockFetch(responses), 50)).resolves.toEqual([
			{
				path: RELEASE_STATE_URL,
				message: "Deployed release state is an HTML page, not the JSON release manifest. Check what the site host serves at this URL.",
			},
		]);
	});

	test("live check still reports other unparseable deployed release state as invalid JSON", async () => {
		const responses = liveResponses(stableRelease(), "{not json");

		const violations = await checkLivePublicVersionSync("unused", mockFetch(responses), 50);
		expect(violations).toHaveLength(1);
		expect(violations[0]!.path).toBe(RELEASE_STATE_URL);
		expect(violations[0]!.message).toStartWith("Deployed release state is not valid JSON: ");
	});

	test("live check rejects a deployed state with a malformed source commit", async () => {
		const responses = liveResponses(stableRelease(), releaseState(undefined, undefined, "not-a-sha"));

		await expect(checkLivePublicVersionSync("unused", mockFetch(responses), 50)).resolves.toEqual([
			{
				path: RELEASE_STATE_URL,
				message: "Deployed release state contains an invalid release or source identity.",
			},
		]);
	});

	test("live check rejects a stable release without binary checksum manifest before reading deployed state", async () => {
		const incompleteAssets = [
			{ name: "skc-linux-x64", browser_download_url: "https://assets.example/skc-linux-x64" },
			{ name: "skc-linux-arm64", browser_download_url: "https://assets.example/skc-linux-arm64" },
			{ name: "skc-darwin-arm64", browser_download_url: "https://assets.example/skc-darwin-arm64" },
			{ name: "skc-darwin-x64", browser_download_url: "https://assets.example/skc-darwin-x64" },
			{ name: "skc-windows-x64.exe", browser_download_url: "https://assets.example/skc-windows-x64.exe" },
			{ name: BINARY_MANIFEST_FILE, browser_download_url: BINARY_MANIFEST_ASSET_URL },
		];
		const responses = liveResponses(stableRelease(incompleteAssets), releaseState());

		await expect(checkLivePublicVersionSync("unused", mockFetch(responses), 50)).resolves.toEqual([
			{
				path: LATEST_RELEASE_API,
				message: `Published release v1.2.3 is incomplete: missing ${BINARY_SHA256_FILE}.`,
			},
		]);
	});

	test("live check rejects malformed binary manifest with the production validator", async () => {
		const evidence = binaryEvidence();
		const responses = liveResponses(stableRelease(), releaseState(), { ...evidence, manifest: "{}\n" });

		const violations = await checkLivePublicVersionSync("unused", mockFetch(responses), 50);
		expect(violations).toHaveLength(1);
		expect(violations[0]).toMatchObject({ path: LATEST_RELEASE_API });
		expect(violations[0]!.message).toContain("Latest stable source release has invalid binary integrity evidence:");
	});

	test("live check rejects a binary manifest belonging to another release tag", async () => {
		const responses = liveResponses(
			stableRelease(),
			releaseState(),
			binaryEvidence("sayknow-v9.9.9", "9.9.9"),
		);

		await expect(checkLivePublicVersionSync("unused", mockFetch(responses), 50)).resolves.toEqual([
			{
				path: LATEST_RELEASE_API,
				message: "Latest stable source release has invalid binary integrity evidence: Binary manifest tag or version does not match the immutable release tag.",
			},
		]);
	});
});
