import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import { loginAntigravity } from "../src/utils/oauth/google-antigravity";
import { loginGeminiCli } from "../src/utils/oauth/google-gemini-cli";

const keys = ["GOOGLE_CLOUD_PROJECT", "GOOGLE_CLOUD_PROJECT_ID"] as const;
const previous: Partial<Record<(typeof keys)[number], string>> = {};
const controller = { onManualCodeInput: async () => "test-code" };

function mockGoogle(load: Response, onboard?: Response) {
	const requests: { action: string; project?: string; authorization: string | null }[] = [];
	const fetchMock = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
		const url = new URL(String(input));
		if (url.href === "https://oauth2.googleapis.com/token") {
			return Response.json({ access_token: "test-access", refresh_token: "test-refresh", expires_in: 3600 });
		}
		if (url.hostname === "www.googleapis.com" && url.pathname === "/oauth2/v1/userinfo") {
			return Response.json({ email: "user@example.com" });
		}
		const action = url.pathname;
		const body = JSON.parse(String(init?.body)) as { cloudaicompanionProject?: string };
		requests.push({
			action,
			project: body.cloudaicompanionProject,
			authorization: new Headers(init?.headers).get("Authorization"),
		});
		if (action === "/v1internal:loadCodeAssist") return load;
		if (action === "/v1internal:onboardUser" && onboard) return onboard;
		throw new Error(`Unexpected OAuth request: ${url}`);
	};
	vi.spyOn(globalThis, "fetch").mockImplementation(Object.assign(fetchMock, { preconnect: fetch.preconnect }));
	return requests;
}

beforeEach(() => {
	for (const key of keys) {
		previous[key] = Bun.env[key];
		delete Bun.env[key];
	}
});

afterEach(() => {
	vi.restoreAllMocks();
	for (const key of keys) {
		if (previous[key] === undefined) delete Bun.env[key];
		else Bun.env[key] = previous[key];
	}
});

describe("Google OAuth project selection", () => {
	it("binds active Gemini CLI credentials to the configured project", async () => {
		Bun.env.GOOGLE_CLOUD_PROJECT = "  workspace-project  ";
		Bun.env.GOOGLE_CLOUD_PROJECT_ID = "other-project";
		const requests = mockGoogle(Response.json({ currentTier: { id: "standard-tier" } }));

		expect(await loginGeminiCli(controller)).toMatchObject({
			projectId: "workspace-project",
			refresh: "test-refresh",
		});
		expect(requests).toEqual([
			{ action: "/v1internal:loadCodeAssist", project: "workspace-project", authorization: "Bearer test-access" },
		]);
	});

	it("binds active Antigravity credentials without starting automatic provisioning", async () => {
		Bun.env.GOOGLE_CLOUD_PROJECT = " ";
		Bun.env.GOOGLE_CLOUD_PROJECT_ID = "workspace-project";
		const requests = mockGoogle(Response.json({ currentTier: { id: "standard-tier" } }));

		expect(await loginAntigravity(controller)).toMatchObject({
			projectId: "workspace-project",
			refresh: "test-refresh",
		});
		expect(requests).toEqual([
			{ action: "/v1internal:loadCodeAssist", project: "workspace-project", authorization: "Bearer test-access" },
		]);
	});

	it("passes the configured Antigravity project to onboarding and propagates denial", async () => {
		Bun.env.GOOGLE_CLOUD_PROJECT = "workspace-project";
		const requests = mockGoogle(Response.json({}), new Response("project denied", { status: 403 }));

		await expect(loginAntigravity(controller)).rejects.toThrow("onboardUser failed: 403");
		expect(requests.map(({ action, project }) => [action, project])).toEqual([
			["/v1internal:loadCodeAssist", "workspace-project"],
			["/v1internal:onboardUser", "workspace-project"],
		]);
	});

	it("preserves automatic provisioning when no Antigravity project is configured", async () => {
		const requests = mockGoogle(
			Response.json({}),
			Response.json({ done: true, response: { cloudaicompanionProject: { id: "managed-project" } } }),
		);

		expect((await loginAntigravity(controller)).projectId).toBe("managed-project");
		expect(requests.map(({ action, project }) => [action, project])).toEqual([
			["/v1internal:loadCodeAssist", undefined],
			["/v1internal:onboardUser", undefined],
		]);
	});
});
