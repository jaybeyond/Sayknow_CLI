import { describe, expect, test } from "bun:test";
import {
	classifyAntigravityActivity,
	classifyBashCommand,
	classifyToolCall,
	STATION_LABELS,
	toModelName,
} from "@sayknow-cli/coding-agent/modes/activity/station-classifier";
import { imageGenTool } from "@sayknow-cli/coding-agent/tools/image-gen";
import { BUILTIN_TOOLS, HIDDEN_TOOLS } from "@sayknow-cli/coding-agent/tools/index";
import { getSearchTools } from "@sayknow-cli/coding-agent/web/search/index";

const CANARY = "CANARY_7f3a9c";

describe("classifyBashCommand", () => {
	test.each([
		["curl -s https://example.com", "network", "curl"],
		["sudo git push origin main", "network", "git"],
		["echo $(gh api repos/x/y)", "network", "gh"],
		["cat a | grep b", "files", "cat"],
		["find . -delete", "files", "find"],
		["bun test", "shell", "bun"],
	])("%s -> %s", (command, station, name) => {
		expect(classifyBashCommand(command)).toEqual({ station, name } as never);
	});

	test.each([
		['FOO=1 timeout -s KILL 30 env BAR=2 /usr/bin/wget "x"', "network", "wget"],
		["git -C repo fetch", "network", "git"],
		["git status && ls", "shell", "git"],
		["ls -la; wc -l file", "files", "ls"],
		['bash -lc "npm install left-pad"', "network", "npm"],
		["eval 'ssh host uptime'", "network", "ssh"],
		["find . -name '*.ts' -exec curl {} \\;", "network", "curl"],
		["find . -exec rm {} \\;", "files", "rm"],
		['echo "$(cat <(gh pr list))"', "network", "bash"],
		["echo `wget -q x`", "network", "wget"],
		["ls 2>&1 | sort", "files", "ls"],
		["(cd sub && ls) || mkdir sub", "shell", "cd"],
		["echo 'curl inside single quotes'", "shell", "echo"],
		["make # curl in a comment", "shell", "make"],
		["cat <<EOF\ncurl example.com\nEOF\nwc -l x", "files", "bash"],
		["$CMD --flag", "shell", "bash"],
		["", "shell", "bash"],
	])("%s -> %s", (command, station, name) => {
		expect(classifyBashCommand(command)).toEqual({ station, name } as never);
	});

	test("scanner limits return a bounded classification for pathological input", () => {
		const inputs = [
			"x".repeat(1_000_000),
			`${"echo a; ".repeat(10_000)}curl x`,
			`${"$(".repeat(5_000)}curl${")".repeat(5_000)}`,
			`${"bash -c '".repeat(50)}curl`,
			`${'"'.repeat(9_999)}\\`,
			"cat <<EOF\n".repeat(2_000),
			`${"`".repeat(4_097)}`,
		];
		// Cost is bounded structurally by the 64-segment budget and 4096-char window (next test);
		// wall-clock thresholds stay out of CI assertions.
		for (const input of inputs) {
			const result = classifyBashCommand(input);
			expect(["shell", "files", "network"]).toContain(result.station);
			expect(result.name).toMatch(/^[A-Za-z0-9_.+:@-]{1,32}$/);
		}
	});

	test("ignores segments past the 64-segment budget and the 4096-char window", () => {
		expect(classifyBashCommand(`${"ls; ".repeat(64)}curl x`).station).toBe("files");
		expect(classifyBashCommand(`${"ls; ".repeat(10)}curl x`).station).toBe("network");
		expect(classifyBashCommand(`ls ${" ".repeat(4_096)}; curl x`).station).toBe("files");
	});

	test("ignores substitutions nested deeper than 4", () => {
		expect(classifyBashCommand("echo $(echo $(echo $(curl x)))").station).toBe("network");
		expect(classifyBashCommand("echo $(echo $(echo $(echo $(curl x))))").station).toBe("shell");
	});

	test("redirections and wrapper options never become the command name", () => {
		const cases: Array<[string, string, string]> = [
			["2>/dev/null curl x", "network", "curl"],
			["> out.txt ls", "files", "ls"],
			["exec 3>/tmp/secret", "shell", "exec"],
			["sudo --user root rm x", "files", "rm"],
			["sudo -D /srv/secret rm x", "files", "rm"],
			["sudo -- rm x", "files", "rm"],
			["timeout --signal KILL 5 curl x", "network", "curl"],
			["sudo --frobnicate secret rm x", "shell", "sudo"],
			["command -v secret", "shell", "command"],
			["cat a >| out", "files", "cat"],
			["ls>/tmp/secret", "files", "ls"],
			["ls&>/tmp/secret", "files", "ls"],
			["exec {fd}>/tmp/secret", "shell", "exec"],
			["<> /tmp/secret ls", "files", "ls"],
			["sudo -iu postgres psql", "shell", "psql"],
			["env -- A=/tmp/secret curl x", "network", "curl"],
			["command -pv secret", "shell", "command"],
			["nice -5 ls", "files", "ls"],
			["sudo -u >/dev/null root ls", "files", "ls"],
			// Arrays, arithmetic, and ANSI-C quotes keep their station but show the `bash` name.
			["paths=(/srv/secret) ls", "files", "bash"],
			["x=$((secret+1)); ls", "files", "bash"],
			['echo "$((secret))"', "shell", "bash"],
			["((secret++)); ls", "files", "bash"],
			["a=(1 2); curl x", "network", "bash"],
			["x=$(( $n + 1 )); curl x", "network", "bash"],
			["echo $'a\\'b'; curl x", "network", "bash"],
			// Only well-known command names are shown; anything else is `bash`.
			["./scripts/deploy.sh prod", "shell", "bash"],
			["zzsecret --flag", "shell", "bash"],
			["python3 -m pytest", "shell", "python3"],
			// Options after the script file are its arguments, not `-c`.
			["bash ./release.sh -c curl", "shell", "bash"],
			["bash -o pipefail -c 'curl x'", "network", "curl"],
			["bash -euo pipefail -c 'curl x'", "network", "curl"],
			["bash -co pipefail 'curl x'", "network", "curl"],
			["bash -c -x 'curl x'", "network", "curl"],
			["bash -c -- 'curl x'", "network", "curl"],
			["npm ci", "network", "npm"],
			["bun i left-pad", "network", "bun"],
		];
		for (const [command, station, name] of cases) {
			const result = classifyBashCommand(command);
			expect([command, result.station, result.name]).toEqual([command, station, name]);
		}
	});

	test("text in argument, redirection, array, and arithmetic positions never becomes the name", () => {
		const secret = "zzsecret";
		const quotings = [
			secret,
			`/p/${secret}`,
			`'/p/${secret}'`,
			`"/p/${secret}"`,
			`$'/p/${secret}'`,
			`$'a\\'b; /p/${secret}'`,
			`"a)b; /p/${secret}"`,
			`'a)b; /p/${secret}'`,
			`"$(printf ')') /p/${secret}"`,
			`\\$'a\\'b'; /p/${secret} x'`,
			`$$'a\\'b'; /p/${secret} x'`,
			`$\\\n'\\';/p/${secret};'`,
		];
		const templates = [
			"ls ARG",
			"ls >ARG",
			"ls > ARG",
			"ls 2>ARG",
			'ls "x">|ARG',
			"ls \\\\>|ARG",
			"ls >| ARG",
			"ls <> ARG",
			"ls &>> ARG",
			"exec {fd}>ARG",
			">ARG ls",
			"2> ARG ls",
			"cat <<< ARG\ncurl x",
			"a=(ARG) ls",
			"a=( \\) ARG ); ls",
			"a=( # c )\nARG\n); ls",
			"a=( $(printf ')') ARG ); ls",
			"a=( x\\ #y ); ls '\n) ARG '",
			"a=( $'\\')' x' ARG ); ls",
			`a=( \${x:-)} ARG ); ls`,
			"a=( $(case x in x) ls;; esac) ARG ); ls",
			"a=( <(case x in x) :;; esac) ARG ); ls",
			"a=( >(case x in x) :;; esac) ARG ); ls",
			"ls >\\\n|ARG",
			"ls 2>\\\n|ARG",
			"cat <\\\n<'EOF'\nE\\\nOF\nARG\nEOF",
			'ls "$\\\n(echo "; ARG ;")"',
			'ls "$\\\n(( 1 + "; ARG ;" ))"',
			"ls \\\\\n>|ARG",
			"x=$(( ARG )); ls",
			'echo "$(( ARG ))"',
			"sudo -u ARG ls",
			"sudo -iu ARG ls",
			"sudo -u >/dev/null ARG ls",
			"env -u ARG ls",
			"timeout -s ARG 5 ls",
			"rm -rf !(ARG)",
			"ls @(x|ARG)",
			"ls { ARG",
			"ls } ARG",
			"ls \\{ ARG",
			`ls \${x:- } ARG`,
			`ls \${x:-;} ARG`,
			`ls "a" \${NAME:-(ARG)} x`,
			`MSG=\${MSG:-hello ARG again} ./run.sh`,
			"x=$[1;ARG ]",
			"x=1\rARG ls",
			"sudo -u root\rARG ls",
			"ARG() { ls; }",
		];
		const leaked: string[] = [];
		for (const template of templates) {
			for (const arg of quotings) {
				const command = template.replace("ARG", () => arg);
				if (classifyBashCommand(command).name.includes(secret)) leaked.push(command);
			}
		}
		expect(leaked).toEqual([]);
		expect(classifyBashCommand("cat <<< x\ncurl https://e.com").station).toBe("network");
	});
});

describe("classifyToolCall", () => {
	const firstPartyNames = [
		...Object.keys(BUILTIN_TOOLS),
		// `computer` is only registered on loadable platforms; it is still a first-party name.
		"computer",
		...Object.keys(HIDDEN_TOOLS),
		imageGenTool.name,
		...getSearchTools().map(tool => tool.name),
	];

	test.each(firstPartyNames)("first-party tool %s has an explicit station", name => {
		const result = classifyToolCall(name, {});
		expect(result.station).not.toBe("hooks");
		expect(result.name).toBe(name as never);
	});

	test("explicit stations from the plan table", () => {
		expect(classifyToolCall("generate_image", {})).toEqual({ station: "network", name: "generate_image" } as never);
		expect(classifyToolCall("browser", {}).station).toBe("browser");
		expect(classifyToolCall("checkpoint", {}).station).toBe("memory");
		expect(classifyToolCall("task", {}).station).toBe("agents");
		expect(classifyToolCall("skill", {}).station).toBe("skills");
		expect(classifyToolCall("todo_write", {}).station).toBe("you");
		expect(classifyToolCall("eval", {}).station).toBe("shell");
	});

	test("unknown non-MCP tools land in Hooks; MCP tools in Network with server/tool", () => {
		expect(classifyToolCall("my_extension_tool", {})).toEqual({
			station: "hooks",
			name: "my_extension_tool",
		} as never);
		expect(classifyToolCall("mcp__srv_tool", {})).toEqual({ station: "network", name: "srv/tool" } as never);
		expect(classifyToolCall("mcp__x", {}).station).toBe("network");
	});

	test("path schemes route read/write/edit/search", () => {
		expect(classifyToolCall("read", { path: "src/a.ts" }).station).toBe("files");
		expect(classifyToolCall("read", { path: "artifact://12" }).station).toBe("files");
		expect(classifyToolCall("read", { path: "https://example.com" }).station).toBe("network");
		expect(classifyToolCall("read", { path: "www.example.com" }).station).toBe("network");
		expect(classifyToolCall("read", { path: "skill://x/SKILL.md" }).station).toBe("skills");
		expect(classifyToolCall("read", { path: "agent://3" }).station).toBe("agents");
		expect(classifyToolCall("read", { path: "memory://root" }).station).toBe("memory");
		expect(classifyToolCall("write", { path: "memory://notes.md" }).station).toBe("memory");
		expect(classifyToolCall("edit", { path: "MEMORY://notes.md" }).station).toBe("memory");
		expect(classifyToolCall("search", { paths: ["memory://"] }).station).toBe("memory");
		expect(classifyToolCall("write", { path: "skill://x" }).station).toBe("files");
		expect(classifyToolCall("search", { paths: ["https://x"] }).station).toBe("files");
	});

	test("bash tool delegates to the command classifier", () => {
		expect(classifyToolCall("bash", { command: "curl x" })).toEqual({ station: "network", name: "curl" } as never);
		expect(classifyToolCall("bash", {})).toEqual({ station: "shell", name: "bash" } as never);
	});
});

describe("station labels", () => {
	test("labels are ASCII and at most 7 cells", () => {
		for (const label of Object.values(STATION_LABELS)) {
			expect(label).toMatch(/^[\x20-\x7e]{1,7}$/);
		}
	});
});

describe("privacy canary", () => {
	test("no canary from args, paths, URLs, or command bodies reaches returned names", () => {
		const results: unknown[] = [
			classifyToolCall("read", { path: `/tmp/${CANARY}/a.ts` }),
			classifyToolCall("read", { path: `https://${CANARY}.example.com` }),
			classifyToolCall("read", { path: `memory://${CANARY}` }),
			classifyToolCall("edit", { path: `skill://${CANARY}` }),
			classifyToolCall("search", { paths: [`agent://${CANARY}`], pattern: CANARY }),
			classifyToolCall("web_search", { query: CANARY }),
			classifyToolCall(`${CANARY} tool with spaces`, {}),
			classifyToolCall(`mcp__srv_${CANARY}-and-a-very-long-suffix-over-32`, { CANARY }),
			classifyBashCommand(`curl https://${CANARY}.example.com`),
			classifyBashCommand(`cat ${CANARY} | grep ${CANARY}`),
			classifyBashCommand(`echo "$(gh api ${CANARY})"`),
			classifyBashCommand(`cat <<EOF\n${CANARY}\nEOF`),
			classifyBashCommand(`/opt/${CANARY}/bin/tool --x`),
			classifyAntigravityActivity({
				toolCallId: "call-1",
				title: `SKC:bash(curl ${CANARY})`,
				status: "completed",
				output: CANARY,
			}),
			classifyAntigravityActivity({
				toolCallId: "skc-acp-url-abc",
				title: `SKC:readInternalUrl(skill://${CANARY})`,
				kind: "mcp",
				status: "completed",
			}),
			classifyAntigravityActivity({
				toolCallId: "native-1",
				title: `Auto-reviewed deny: rm -rf /${CANARY}`,
				kind: "execute",
				status: "failed",
			}),
			classifyAntigravityActivity({
				toolCallId: "native-2",
				title: `Read ${CANARY}.md`,
				kind: `${CANARY} kind`,
				status: "completed",
			}),
		];
		expect(JSON.stringify(results)).not.toContain(CANARY);
	});
});

describe("classifyAntigravityActivity", () => {
	test("auto-review allow is ignored and deny is a single failure named denied", () => {
		expect(
			classifyAntigravityActivity({
				toolCallId: "n1",
				title: "Auto-reviewed allow: SKC:execute",
				kind: "mcp",
				status: "completed",
			}),
		).toEqual({ status: "ignored" });
		expect(
			classifyAntigravityActivity({
				toolCallId: "n2",
				title: "Auto-reviewed deny: ls",
				kind: "execute",
				status: "failed",
			}),
		).toEqual({ status: "failed", station: "shell", name: "denied" } as never);
	});

	test.each([
		["read", "files"],
		["search", "files"],
		["edit", "files"],
		["delete", "files"],
		["move", "files"],
		["execute", "shell"],
		["fetch", "network"],
		["think", "model"],
		["switch_mode", "model"],
		["mcp", "network"],
		["other", "hooks"],
		[undefined, "hooks"],
	])("native kind %s -> %s", (kind, station) => {
		const result = classifyAntigravityActivity({
			toolCallId: "native",
			title: "Native title",
			...(kind ? { kind } : {}),
			status: "completed",
		});
		expect(result).toEqual({ status: "completed", station, name: kind ?? "other" } as never);
	});

	test("bridged bash title uses the command for the station only", () => {
		expect(
			classifyAntigravityActivity({
				toolCallId: "skc-acp-1",
				title: "SKC:bash(git push)",
				kind: "mcp",
				status: "failed",
			}),
		).toEqual({ status: "failed", station: "network", name: "bash" } as never);
	});

	test("bridged non-bash titles are classified by tool name only, so path schemes do not apply", () => {
		expect(
			classifyAntigravityActivity({
				toolCallId: "skc-acp-2",
				title: "SKC:read(memory://notes.md)",
				kind: "mcp",
				status: "completed",
			}),
		).toEqual({ status: "completed", station: "files", name: "read" } as never);
	});
});

describe("toModelName", () => {
	test.each([
		["gpt-5.1", "gpt-5.1"],
		["openai/gpt-4o:free", "gpt-4o:free"],
		["us.anthropic.claude-sonnet-4-20250514-v1:0", "us.anthropic.claude-sonnet-4-20250514-v1:0"],
		["anthropic/claude-3-5-sonnet@20241022", "claude-3-5-sonnet@20241022"],
		["vertex/claude-3-5-sonnet@20241022:thinking", "claude-3-5-sonnet@20241022:thinking"],
		["https://u:p@host/v1/gpt-4o", "gpt-4o"],
		["\u001b[31mprovider/\u001b[32mgpt-4o", "gpt-4o"],
	])("accepts legitimate model ID %s -> %s", (raw, expected) => {
		expect(toModelName(raw)).toBe(expected as never);
	});

	test.each([
		"https://u:p@host",
		"https://token@host",
		"http://example.com",
		"u:p@host",
		"provider/u:p@host",
		"provider\\user:secret@internal.host",
		"bad name with spaces",
		"",
	])("rejects credential-shaped or invalid model ID %s -> model", raw => {
		expect(toModelName(raw)).toBe("model" as never);
	});
});
