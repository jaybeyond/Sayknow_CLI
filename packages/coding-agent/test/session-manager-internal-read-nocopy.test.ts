import { afterAll, afterEach, beforeAll, describe, expect, it } from "bun:test";
import { Agent } from "@sayknow-cli/agent-core";
import { getBundledModel, type UserMessage } from "@sayknow-cli/ai";
import { ModelRegistry } from "@sayknow-cli/coding-agent/config/model-registry";
import { resetSettingsForTest, Settings } from "@sayknow-cli/coding-agent/config/settings";
import { FooterComponent } from "@sayknow-cli/coding-agent/modes/components/footer";
import { initTheme } from "@sayknow-cli/coding-agent/modes/theme/theme";
import { AgentSession } from "@sayknow-cli/coding-agent/session/agent-session";
import { AuthStorage } from "@sayknow-cli/coding-agent/session/auth-storage";
import {
	createReadonlySessionManager,
	type SessionEntry,
	SessionManager,
	type SessionMessageEntry,
} from "@sayknow-cli/coding-agent/session/session-manager";
import {
	getBranchForInternalRead,
	getEntriesForInternalRead,
} from "@sayknow-cli/coding-agent/session/session-manager-internal";

const sessions: AgentSession[] = [];
const authStorages: AuthStorage[] = [];

beforeAll(async () => {
	resetSettingsForTest();
	await Settings.init({ inMemory: true });
	await initTheme();
});

afterAll(() => {
	resetSettingsForTest();
});

afterEach(async () => {
	for (const session of sessions.splice(0)) {
		await session.dispose();
	}
	for (const authStorage of authStorages.splice(0)) {
		authStorage.close();
	}
});

function createUserMessage(text: string, timestamp: number): UserMessage {
	return {
		role: "user",
		content: text,
		timestamp,
	};
}

function contentOf(entry: SessionEntry | undefined): unknown {
	if (entry?.type !== "message" || entry.message.role !== "user") throw new Error("Expected a user message entry");
	return entry.message.content;
}

describe("SessionManager internal read zero-copy & defensive copy contract", () => {
	it("hot paths do not copy session history across streaming chunks or footer renders", async () => {
		const bundledModel = getBundledModel("anthropic", "claude-sonnet-4-5");
		if (!bundledModel) throw new Error("Expected bundled anthropic model");

		const authStorage = await AuthStorage.create(":memory:");
		authStorage.setRuntimeApiKey("anthropic", "test-key");
		authStorages.push(authStorage);

		const sessionManager = SessionManager.inMemory();
		for (let i = 0; i < 200; i++) {
			sessionManager.appendMessage(createUserMessage(`history message ${i}`, i + 1));
		}

		// Repeated internal reads at the same revision return the exact same snapshot identity
		// and never invoke the public cloning materializers.
		const statsBefore = sessionManager.getObservabilityStatsForTests();
		const branchA = getBranchForInternalRead(sessionManager);
		const branchB = getBranchForInternalRead(sessionManager);
		const entriesA = getEntriesForInternalRead(sessionManager);
		const entriesB = getEntriesForInternalRead(sessionManager);
		expect(branchA).toBe(branchB);
		expect(entriesA).toBe(entriesB);
		expect(branchA.length).toBe(200);
		expect(entriesA.length).toBe(200);

		// Appending an entry invalidates the revision-keyed cache cleanly.
		sessionManager.appendMessage(createUserMessage("after append", 201));
		const branchC = getBranchForInternalRead(sessionManager);
		expect(branchC).not.toBe(branchA);
		expect(branchC.length).toBe(201);

		const streamingMessage = { role: "user" as const, content: "streaming", timestamp: 300 };
		const agent = new Agent({
			initialState: {
				model: { ...bundledModel, contextWindow: 200_000 },
				systemPrompt: ["Test"],
				tools: [],
				messages: [streamingMessage],
			},
		});
		const session = new AgentSession({
			agent,
			sessionManager,
			settings: Settings.isolated({ "compaction.enabled": false, "todo.reminders": false }),
			modelRegistry: new ModelRegistry(authStorage),
		});
		sessions.push(session);

		// Simulate 25 streaming chunks (invalidating getContextUsage cache on every chunk)
		// and 25 footer renders. Neither hot path may invoke public getBranch() or getEntries().
		const footer = new FooterComponent(session);
		for (let chunk = 0; chunk < 25; chunk++) {
			streamingMessage.content += ` chunk-${chunk}`;
			expect(session.getContextUsage()).toBeDefined();
			expect(footer.render(100).length).toBeGreaterThan(0);
		}
		footer.dispose();

		const statsAfter = sessionManager.getObservabilityStatsForTests();
		expect(statsAfter.getBranchMaterializerCallCount).toBe(statsBefore.getBranchMaterializerCallCount);
		expect(statsAfter.getEntriesMaterializerCallCount).toBe(statsBefore.getEntriesMaterializerCallCount);
		expect(statsAfter.publicMaterializerCallCount).toBe(statsBefore.publicMaterializerCallCount);
	});

	it("public and extension callers still receive isolated copies that cannot mutate manager state", () => {
		const sessionManager = SessionManager.inMemory();
		sessionManager.appendMessage(createUserMessage("original message", 1));
		sessionManager.appendMessage(createUserMessage("second message", 2));

		const branchCopy = sessionManager.getBranch();
		const entriesCopy = sessionManager.getEntries();
		expect(branchCopy).not.toBe(getBranchForInternalRead(sessionManager));
		expect(entriesCopy).not.toBe(getEntriesForInternalRead(sessionManager));

		// Mutate the returned public copies in place (as mutating callers like pruning do).
		(branchCopy[0] as SessionMessageEntry).message = createUserMessage("mutated via getBranch", 999);
		branchCopy.pop();
		(entriesCopy[1] as SessionMessageEntry).message = createUserMessage("mutated via getEntries", 998);
		entriesCopy.length = 0;

		// Manager's internal read and subsequent public reads must be completely unaffected.
		const afterInternalBranch = getBranchForInternalRead(sessionManager);
		expect(afterInternalBranch.length).toBe(2);
		expect(contentOf(afterInternalBranch[0])).toBe("original message");
		expect(contentOf(afterInternalBranch[1])).toBe("second message");

		const afterPublicBranch = sessionManager.getBranch();
		expect(afterPublicBranch.length).toBe(2);
		expect(contentOf(afterPublicBranch[0])).toBe("original message");
		expect(contentOf(afterPublicBranch[1])).toBe("second message");

		// Extension read-only facade still returns frozen copies.
		const readonlyFacade = createReadonlySessionManager(sessionManager);
		const extBranch = readonlyFacade.getBranch();
		const extEntries = readonlyFacade.getEntries();
		expect(Object.isFrozen(extBranch)).toBe(true);
		expect(Object.isFrozen(extBranch[0])).toBe(true);
		expect(Object.isFrozen(extEntries)).toBe(true);
		expect(extBranch).not.toBe(afterInternalBranch);
	});
});
