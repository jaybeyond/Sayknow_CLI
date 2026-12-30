/**
 * Lightweight GitHub Releases latest-version lookup shared by interactive
 * startup checks (`main.ts`) and `skc update` (`update-cli.ts`).
 *
 * Kept separate from `update-cli.ts` so interactive startup never pulls in
 * updater or installer modules.
 */

export const RELEASE_REPO = "jaybeyond/Sayknow_CLI";
const GITHUB_LATEST_RELEASE_URL = `https://github.com/${RELEASE_REPO}/releases/latest`;
const CANONICAL_RELEASE_TAG_RE = /\/releases\/tag\/(sayknow-v(\d+\.\d+\.\d+))(?:[/?#]|$)/;

export interface ReleaseInfo {
	tag: string;
	version: string;
}

/**
 * Resolve the latest stable release tag from GitHub Releases via the `/releases/latest`
 * redirect, avoiding GitHub REST API unauthenticated rate limits and npm registry coupling.
 */
export async function fetchLatestGitHubRelease(
	fetchImpl: (input: string | URL, init?: RequestInit) => Promise<Response> = fetch,
): Promise<ReleaseInfo> {
	const response = await fetchImpl(GITHUB_LATEST_RELEASE_URL, { redirect: "manual" });
	const isRedirect = response.status >= 300 && response.status < 400;
	if (!isRedirect && !response.ok) {
		throw new Error(`Failed to fetch release info: HTTP ${response.status} ${response.statusText}`.trim());
	}

	const candidateUrl = isRedirect ? (response.headers.get("location") ?? "") : response.url;
	const match = candidateUrl.match(CANONICAL_RELEASE_TAG_RE);
	if (!match?.[1] || !match[2]) {
		throw new Error(
			`Latest GitHub release did not resolve to a canonical sayknow-vX.Y.Z tag: ${candidateUrl || "(empty)"}`,
		);
	}

	return {
		tag: match[1],
		version: match[2],
	};
}
