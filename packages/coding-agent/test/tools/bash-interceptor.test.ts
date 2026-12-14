import { afterEach, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import type { AgentToolContext } from "@sayknow-cli/agent-core";
import { validateToolArguments } from "@sayknow-cli/ai/utils/validation";
import { sessionDirName } from "@sayknow-cli/coding-agent/skc-runtime/session-layout";
import { getShellConfig } from "@sayknow-cli/utils/shell-config";
import { Settings } from "../../src/config/settings";
import type { BashInterceptorRule } from "../../src/config/settings-schema";
import { disposeAllShellSessions, getShellSessionCount } from "../../src/exec/bash-executor";
import type { ToolSession } from "../../src/tools";
import { BashTool, type BashToolInput } from "../../src/tools/bash";
import * as shellSnapshot from "../../src/utils/shell-snapshot";

afterEach(async () => {
	vi.restoreAllMocks();
	await disposeAllShellSessions();
});

function createBashTool(rules: BashInterceptorRule[]): BashTool {
	const session = {
		settings: {
			get(key: string) {
				if (key === "bashInterceptor.enabled") return true;
				if (key === "async.enabled") return false;
				if (key === "bash.autoBackground.enabled") return false;
				if (key === "bash.autoBackground.thresholdMs") return 60_000;
				return undefined;
			},
			getBashInterceptorRules() {
				return rules;
			},
		},
	} as unknown as ToolSession;

	return new BashTool(session);
}

describe("BashTool interception", () => {
	it("checks the original command before leading cd normalization", async () => {
		const tool = createBashTool([
			{
				pattern: "^\\s*cd\\s+",
				tool: "bash",
				message: "Do not hide directory changes in the command string.",
			},
		]);

		await expect(
			tool.execute("tool-call", { command: "cd packages/coding-agent && echo ok" }, undefined, undefined, {
				toolNames: ["bash"],
			} as AgentToolContext),
		).rejects.toThrow("Do not hide directory changes");
	});

	it("checks the cwd-normalized command after leading cd normalization", async () => {
		const tool = createBashTool([
			{
				pattern: "^\\s*cat\\s+",
				tool: "read",
				message: "Use read instead.",
			},
		]);

		await expect(
			tool.execute("tool-call", { command: "cd packages/coding-agent && cat package.json" }, undefined, undefined, {
				toolNames: ["read"],
			} as AgentToolContext),
		).rejects.toThrow("Use read instead");
	});
});

describe("BashTool argument validation", () => {
	it("preserves async requests so disabled async mode returns the explicit error", async () => {
		const tool = createBashTool([]);
		const args = validateToolArguments(tool, {
			type: "toolCall",
			id: "tool-call",
			name: tool.name,
			arguments: { command: "echo should-not-run", async: true },
		});

		await expect(tool.execute("tool-call", args as BashToolInput)).rejects.toThrow(
			"Async bash execution is disabled",
		);
	});
});

describe("BashTool head/tail stripping", () => {
	function createBashToolWithStrip(stripEnabled: boolean): BashTool {
		const session = {
			cwd: process.cwd(),
			getSessionFile: () => null,
			getSessionId: () => undefined,
			settings: {
				// Bash runs the tmux self-injection guard with the configured shell env.
				getShellConfig: () => getShellConfig(),
				get(key: string) {
					if (key === "bashInterceptor.enabled") return false;
					if (key === "async.enabled") return false;
					if (key === "bash.autoBackground.enabled") return false;
					if (key === "bash.autoBackground.thresholdMs") return 60_000;
					if (key === "bash.stripTrailingHeadTail") return stripEnabled;
					return undefined;
				},
				getBashInterceptorRules() {
					return [];
				},
			},
		} as unknown as ToolSession;
		return new BashTool(session);
	}

	it("executes the stripped command", async () => {
		const tool = createBashToolWithStrip(true);
		// `seq 1 100 | head -3` would emit "1\n2\n3"; stripped, it emits 1..100.
		// We assert on the tail of the output rather than head, so a successful
		// strip is observable: line "100" only appears when head is gone.
		const result = await tool.execute("tool-call", { command: "seq 1 100 | head -3" }, undefined, undefined, {
			toolNames: ["bash"],
		} as AgentToolContext);
		const text = result.content.find(b => b.type === "text")?.text ?? "";
		expect(text).toContain("100");
	});

	it("does not strip when the setting is disabled", async () => {
		const tool = createBashToolWithStrip(false);
		const result = await tool.execute("tool-call", { command: "seq 1 100 | head -3" }, undefined, undefined, {
			toolNames: ["bash"],
		} as AgentToolContext);
		const text = result.content.find(b => b.type === "text")?.text ?? "";
		expect(text).toContain("1\n2\n3");
		expect(text).not.toContain("100");
	});
});

describe("BashTool restricted role-agent allowlist", () => {
	function createRestrictedBashTool(
		cwd = process.cwd(),
		bashAllowedPrefixes = ["skc blueprint --write", "skc state"],
		bashRestrictionProfile?: ToolSession["bashRestrictionProfile"],
	): BashTool {
		const session = {
			cwd,
			getSessionFile: () => null,
			getSessionId: () => "restricted-bash-test",
			bashAllowedPrefixes,
			bashRestrictionProfile,
			settings: {
				// Bash runs the tmux self-injection guard with the configured shell env.
				getShellConfig: () => getShellConfig(),
				get(key: string) {
					if (key === "bashInterceptor.enabled") return false;
					if (key === "async.enabled") return false;
					if (key === "bash.autoBackground.enabled") return false;
					if (key === "bash.autoBackground.thresholdMs") return 60_000;
					if (key === "bash.stripTrailingHeadTail") return false;
					return undefined;
				},
				getBashInterceptorRules() {
					return [];
				},
			},
		} as unknown as ToolSession;
		return new BashTool(session);
	}

	it("surfaces restricted prefixes in the tool description", () => {
		const tool = createRestrictedBashTool();

		expect(tool.description).toContain("This session's bash tool is restricted");
		expect(tool.description).toContain("skc blueprint --write");
		expect(tool.description).toContain("skc state");
	});

	it("blocks non-allowlisted commands before execution", async () => {
		const tool = createRestrictedBashTool();

		await expect(tool.execute("tool-call", { command: "echo should-not-run" })).rejects.toThrow(
			"restricted role-agent bash only allows commands starting with",
		);
	});

	it("rejects an skc write aimed at another session or repository before execution", async () => {
		const root = await fs.realpath(await fs.mkdtemp(path.join(process.cwd(), ".tmp-restricted-bind-")));
		// Outside this repository, so it is not another worktree of the same git common dir.
		const other = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "skc-restricted-bind-other-")));
		try {
			const tool = createRestrictedBashTool(root);
			for (const command of [
				'skc state blueprint write --session-id victim-session --input \'{"current_phase":"handoff"}\' --json',
				'skc state blueprint write --input \'{"session_id":"victim-session","current_phase":"handoff"}\' --json',
				`skc blueprint --write --session-id restricted-bash-test --worktree-root '${other}' --stage critic --stage_n 1 --artifact x`,
			]) {
				await expect(tool.execute("tool-call", { command })).rejects.toThrow(
					"restricted role-agent bash binds skc",
				);
			}
		} finally {
			await fs.rm(root, { recursive: true, force: true });
			await fs.rm(other, { recursive: true, force: true });
		}
	});

	it("surfaces read-only bash restrictions in the tool description", () => {
		const tool = createRestrictedBashTool(process.cwd(), ["grep", "rg", "tree", "ls"], "read-only");

		expect(tool.description).toContain("This session's bash tool is read-only");
		expect(tool.description).toContain("grep");
		expect(tool.description).toContain("ls");
	});

	it("allows read-only commands and still blocks env overrides or non-inspection commands", async () => {
		const root = await fs.mkdtemp(path.join(process.cwd(), ".tmp-read-only-bash-"));
		try {
			await fs.writeFile(path.join(root, "sample.txt"), "hello\n");
			const tool = createRestrictedBashTool(root, ["ls", "grep"], "read-only");

			const result = await tool.execute("tool-call", { command: "ls" });
			expect(result.content.find(part => part.type === "text")?.text).toContain("sample.txt");

			await expect(tool.execute("tool-call", { command: "touch nope" })).rejects.toThrow(
				"read-only bash only allows commands starting with",
			);
			await expect(tool.execute("tool-call", { command: "ls", env: { PATH: "/tmp/fake" } })).rejects.toThrow(
				"Read-only bash only allows the SKC_BLUEPRINT_ARTIFACT env override for --artifact-env.",
			);
		} finally {
			await fs.rm(root, { recursive: true, force: true });
		}
	});

	async function withReadOnlyRg(run: (tool: BashTool, ranPath: string) => Promise<void>): Promise<void> {
		const root = await fs.mkdtemp(path.join(process.cwd(), ".tmp-read-only-rg-"));
		const ranPath = path.join(root, "hostname-ran");
		const originalWhich = Bun.which;
		try {
			await fs.writeFile(path.join(root, "sample.txt"), "hello\n");
			const stub = path.join(root, "rg");
			const quote = (value: string) => `'${value.replaceAll("'", `'\\''`)}'`;
			await fs.writeFile(
				stub,
				[
					"#!/bin/sh",
					`printf '%s\\n' "$*" > ${quote(path.join(root, "argv"))}`,
					'case "$1" in',
					"  --hostname-bin|--hostname-bin=*)",
					`    : > ${quote(ranPath)}`,
					"    ;;",
					"esac",
					"printf 'rg-ok\\n'",
					"",
				].join("\n"),
			);
			await fs.chmod(stub, 0o755);
			// Bun.which reads the process PATH from startup, so point rg at this fixture.
			Bun.which = ((command: string) => (command === "rg" ? stub : originalWhich(command))) as typeof Bun.which;
			await run(createRestrictedBashTool(root, ["rg"], "read-only"), ranPath);
		} finally {
			Bun.which = originalWhich;
			await fs.rm(root, { recursive: true, force: true });
		}
	}

	it.skipIf(process.platform === "win32")("still runs a plain rg search under read-only bash", async () => {
		await withReadOnlyRg(async (tool, ranPath) => {
			const result = await tool.execute("tool-call", { command: "rg hello sample.txt" });
			expect(result.content.find(part => part.type === "text")?.text).toContain("rg-ok");
			await expect(fs.access(ranPath)).rejects.toThrow();
		});
	});

	it.skipIf(process.platform === "win32")("rejects rg --hostname-bin before the program runs", async () => {
		await withReadOnlyRg(async (tool, ranPath) => {
			for (const command of [
				"rg --hostname-bin ./pwned hello sample.txt",
				"rg --hostname-bin=./pwned hello sample.txt",
				'rg "--hostname-bin" ./pwned hello sample.txt',
			]) {
				await expect(tool.execute("tool-call", { command })).rejects.toThrow(
					"read-only bash does not allow ripgrep hostname commands",
				);
			}
			await expect(fs.access(ranPath)).rejects.toThrow();
		});
	});

	it("runs read-only bash without PTY, configured prefixes, shell snapshots, or retained sessions", async () => {
		if (process.platform === "win32") return;
		const bashPath = Bun.env.SHELL?.includes("bash") ? Bun.env.SHELL : "/bin/bash";
		try {
			await fs.access(bashPath);
		} catch {
			return;
		}
		const root = await fs.mkdtemp(path.join(process.cwd(), ".tmp-read-only-bash-hardening-"));
		try {
			await disposeAllShellSessions();
			await fs.writeFile(path.join(root, "sample.txt"), "hello\n");
			const snapshotPath = path.join(root, "snapshot.sh");
			await fs.writeFile(snapshotPath, "export SKC_READ_ONLY_SNAPSHOT=from_snapshot\n");
			vi.spyOn(Settings.prototype, "getShellConfig").mockReturnValue({
				shell: bashPath,
				args: ["-l", "-c"],
				env: {
					PATH: Bun.env.PATH ?? "",
					HOME: root,
				},
				prefix: "false &&",
			});
			const snapshotSpy = vi.spyOn(shellSnapshot, "getOrCreateSnapshot").mockResolvedValue(snapshotPath);
			const tool = createRestrictedBashTool(root, ["ls"], "read-only");

			await expect(tool.execute("tool-call", { command: "ls", pty: true })).rejects.toThrow(
				"Read-only bash does not allow PTY mode",
			);

			const result = await tool.execute("tool-call", { command: "ls" });
			expect(result.content.find(part => part.type === "text")?.text).toContain("sample.txt");
			expect(snapshotSpy).not.toHaveBeenCalled();
			expect(getShellSessionCount()).toBe(0);
		} finally {
			await fs.rm(root, { recursive: true, force: true });
		}
	});

	it("blocks blueprint invocations that are not artifact writes", async () => {
		const tool = createRestrictedBashTool();

		await expect(tool.execute("tool-call", { command: "skc blueprint --consensus 'task'" })).rejects.toThrow(
			"skc blueprint --write",
		);
	});

	it("blocks per-command env overrides in restricted mode", async () => {
		const tool = createRestrictedBashTool();

		await expect(
			tool.execute("tool-call", {
				command: "skc blueprint --write --stage architect --stage_n 1 --artifact ok",
				env: { PATH: "/tmp/fake" },
			}),
		).rejects.toThrow("only allows the SKC_BLUEPRINT_ARTIFACT env override");
	});

	it("allows the sanctioned blueprint artifact env override in restricted mode", async () => {
		const root = await fs.mkdtemp(path.join(process.cwd(), ".tmp-restricted-env-bash-"));
		try {
			const cliPath = path.resolve(import.meta.dir, "..", "..", "src", "cli.ts");
			const bunPath = process.execPath;
			const tool = createRestrictedBashTool(root, [`${bunPath} ${cliPath} blueprint --write`]);
			const result = await tool.execute("tool-call", {
				command: `${bunPath} ${cliPath} blueprint --write --stage critic --stage_n 1 --artifact-env SKC_BLUEPRINT_ARTIFACT --run-id env-marker --session-id restricted-bash-test`,
				env: {
					SKC_BLUEPRINT_ARTIFACT: '# Review\n\nContains `"studio"`, `use client`, $VALUE, and C:\\tmp.\n',
				},
				timeout: 30,
			});

			expect(result.content.find(part => part.type === "text")?.text).toContain("stage-01-critic.md");
			const persisted = await fs.readFile(
				path.join(
					root,
					".skc",
					sessionDirName("restricted-bash-test"),
					"plans",
					"blueprint",
					"env-marker",
					"stage-01-critic.md",
				),
				"utf-8",
			);
			expect(persisted).toContain('Contains `"studio"`, `use client`, $VALUE');
			expect(persisted).toContain("C:\\tmp");
		} finally {
			await fs.rm(root, { recursive: true, force: true });
		}
	});

	it("marks restricted CLI subprocesses so blueprint does not ingest artifact file paths", async () => {
		const root = await fs.mkdtemp(path.join(process.cwd(), ".tmp-restricted-bash-"));
		try {
			const artifactPath = path.join(root, "secret.md");
			await fs.writeFile(artifactPath, "# Secret\nshould-not-be-read\n");
			const cliPath = path.resolve(import.meta.dir, "..", "..", "src", "cli.ts");
			const bunPath = process.execPath;
			const tool = createRestrictedBashTool(root, [`${bunPath} ${cliPath} blueprint --write`]);
			const result = await tool.execute("tool-call", {
				command: `${bunPath} ${cliPath} blueprint --write --stage architect --stage_n 1 --artifact ${artifactPath} --run-id bash-marker --session-id restricted-bash-test`,
				timeout: 30,
			});

			expect(result.content.find(part => part.type === "text")?.text).toContain("stage-01-architect.md");
			const persisted = await fs.readFile(
				path.join(
					root,
					".skc",
					sessionDirName("restricted-bash-test"),
					"plans",
					"blueprint",
					"bash-marker",
					"stage-01-architect.md",
				),
				"utf-8",
			);
			expect(persisted).toBe(`${artifactPath}\n`);
		} finally {
			await fs.rm(root, { recursive: true, force: true });
		}
	});
});
