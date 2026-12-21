/**
 * Adversarial regression suite for the Activity Map side pane: bash-name privacy
 * (AC14), scanner caps (AC24), pane/host width and budget (AC5/AC12e/AC22-iii),
 * render delivery (AC13b), static display (AC12f), IRC exclusion (AC3), and
 * settings (AC2), exercised from the outside.
 */
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "bun:test";
import * as path from "node:path";
import { Agent } from "@sayknow-cli/agent-core";
import type { AssistantMessage } from "@sayknow-cli/ai";
import { resetSettingsForTest, Settings } from "@sayknow-cli/coding-agent/config/settings";
import { getLanguage, setLanguage } from "@sayknow-cli/coding-agent/i18n/index";
import { initTheme } from "@sayknow-cli/coding-agent/modes/theme/theme";
import { type Component, visibleWidth } from "@sayknow-cli/tui";
import { logger, TempDir } from "@sayknow-cli/utils";
import {
	type AntigravityRuntimeHooks,
	type AntigravityToolActivity,
	getAntigravityAcpRuntime,
} from "../src/antigravity/acp-runtime";
import type { Rule } from "../src/capability/rule";
import { KeybindingsManager } from "../src/config/keybindings";
import { ModelRegistry } from "../src/config/model-registry";
import {
	type ActivityEvent,
	ActivityLedger,
	type ActivityState,
	type FeedRow,
	INITIAL_ACTIVITY_STATE,
	reduceActivity,
} from "../src/modes/activity/activity-ledger";
import {
	type ActivityName,
	classifyAntigravityActivity,
	classifyBashCommand,
	classifyToolCall,
	toActivityName,
} from "../src/modes/activity/station-classifier";
import { ActivityMapPane, type ActivityMapTheme, renderActivityPane } from "../src/modes/components/activity-map-pane";
import { IrcSidebarPane } from "../src/modes/components/irc-sidebar";
import { SidePaneSplitViewComponent } from "../src/modes/components/side-pane-split";
import { InteractiveMode } from "../src/modes/interactive-mode";
import { AgentSession, type AgentSessionEvent, type AgentSessionEventListener } from "../src/session/agent-session";
import { AuthStorage } from "../src/session/auth-storage";
import { SessionManager } from "../src/session/session-manager";

const CANARY = "CANARY_RT_9d41";
const CONTROL_CHARS = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/;

const plainTheme: ActivityMapTheme = {
	fg: (_color, text) => text,
	bold: text => text,
	getSymbolPreset: () => "unicode",
};

function assistant(model: string): AssistantMessage {
	return {
		role: "assistant",
		content: [{ type: "text", text: `reply ${CANARY}` }],
		api: "anthropic-messages",
		provider: "anthropic",
		model,
		stopReason: "stop",
		usage: {
			input: 0,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 0,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		timestamp: 1,
	};
}

const start = (toolCallId: string, toolName: string, args: Record<string, unknown>): AgentSessionEvent => ({
	type: "tool_execution_start",
	toolCallId,
	toolName,
	args,
});

const end = (toolCallId: string, toolName: string, isError = false): AgentSessionEvent => ({
	type: "tool_execution_end",
	toolCallId,
	toolName,
	isError,
	result: { content: [{ type: "text", text: `output ${CANARY}` }] },
});

const hookMessage = (customType: string, timestamp: number): AgentSessionEvent => ({
	type: "message_start",
	message: { role: "hookMessage", customType, content: `hook ${CANARY}`, display: true, timestamp },
});

const rule = (name: string): Rule => ({
	name,
	path: `/secret/${CANARY}/rules/x.md`,
	content: `body ${CANARY}`,
	_source: { provider: "test", providerName: "test", path: `/secret/${CANARY}`, level: "project" },
});

/** Every row the pane can produce for a snapshot, across layouts, widths, and budgets. */
function renderEverything(ledger: ActivityLedger): string {
	const out: string[] = [];
	for (const width of [30, 36, 60, 200]) {
		for (const layout of ["rows", "map"] as const) {
			out.push(...renderActivityPane(ledger.snapshot(), width, layout, plainTheme, { rowBudget: 25 }));
		}
		const pane = new ActivityMapPane(ledger, plainTheme);
		out.push(...pane.render(width, { rowBudget: 25, terminalRows: 48 }));
	}
	return out.join("\n");
}

function expectNoCanary(ledger: ActivityLedger): void {
	expect(JSON.stringify(ledger.snapshot())).not.toContain(CANARY);
	expect(renderEverything(ledger)).not.toContain(CANARY);
}

// ---------------------------------------------------------------------------
// AC14 privacy canary
// ---------------------------------------------------------------------------

describe("red-team AC14: canary never reaches the snapshot or rendered rows", () => {
	it("tool args, read URLs with secrets, MCP args, and tool output", () => {
		const ledger = new ActivityLedger();
		const events: AgentSessionEvent[] = [
			start("a1", "read", { path: `/home/${CANARY}/id_rsa` }),
			start("a2", "read", { path: `https://api.example.com/v1?token=${CANARY}&key=${CANARY}` }),
			start("a3", "read", { path: `https://user:${CANARY}@example.com/x` }),
			start("a4", "read", { path: `memory://${CANARY}/note` }),
			start("a5", "read", { path: `skill://${CANARY}` }),
			start("a6", "read", { path: `agent://${CANARY}` }),
			start("a7", "write", { path: `/tmp/${CANARY}.txt`, content: CANARY }),
			start("a8", "edit", { path: `memory://x/${CANARY}`, edits: [{ old: CANARY, new: CANARY }] }),
			start("a9", "search", { paths: [`/srv/${CANARY}`], pattern: CANARY }),
			start("a10", "web_search", { query: CANARY }),
			start("a11", "mcp__github__create_issue", { title: CANARY, body: `token=${CANARY}` }),
			start("a12", "mcp__bad", { arg: CANARY }),
			start("a13", "task", { prompt: CANARY }),
			start("a14", "ask", { question: CANARY }),
			start("a15", "custom_ext_tool", { secret: CANARY }),
			start("a16", "bash", { command: 42, cwd: `/x/${CANARY}` }),
		];
		for (const event of events) ledger.applySessionEvent(event);
		expectNoCanary(ledger);
		for (const event of events) {
			if (event.type === "tool_execution_start") ledger.applySessionEvent(end(event.toolCallId, event.toolName));
		}
		expectNoCanary(ledger);
		expect(ledger.snapshot().stations.network.total).toBeGreaterThanOrEqual(4);
	});

	it("bash bodies: arguments, $(...), backticks, heredocs, quotes, pipes, -c scripts", () => {
		const commands = [
			`curl -H "Authorization: Bearer ${CANARY}" https://x.example/${CANARY}`,
			`echo $(cat /home/${CANARY}/secret)`,
			`echo "$(printf '%s' ${CANARY})"`,
			`echo \`printf ${CANARY}\``,
			`cat <<EOF\n${CANARY} --flag\nrm -rf /${CANARY}\nEOF\nls`,
			`cat <<'EOF'\n${CANARY}\nEOF`,
			`cat <<-EOF\n\t${CANARY}\n\tEOF`,
			`cat <<EOF\n${CANARY} never terminated`,
			`grep ${CANARY} /etc/${CANARY} | sort | uniq`,
			`git -C /repo/${CANARY} push origin ${CANARY}`,
			`bash -c 'cat /x/${CANARY}'`,
			`sh -c "curl https://x/?t=${CANARY}"`,
			`eval "ls /x/${CANARY}"`,
			`find /x/${CANARY} -exec rm {} \\;`,
			`TOKEN=${CANARY} AWS_SECRET=${CANARY} bun test`,
			`sudo -u ${CANARY} git push`,
			`timeout 5 curl https://x/${CANARY}`,
			`echo hi > /tmp/${CANARY}; ls /x/${CANARY}`,
			`(cd /x/${CANARY} && ls)`,
			`{ ls /x/${CANARY}; }`,
			`echo "unbalanced ${CANARY}`,
			`echo 'unbalanced ${CANARY}`,
			`echo $(echo $(echo ${CANARY}`,
			`# ${CANARY}\nls`,
			`echo ${CANARY} 2>&1 | tee /tmp/${CANARY}`,
			`/opt/${CANARY}/../bin/ls -la`,
		];
		const ledger = new ActivityLedger();
		commands.forEach((command, i) => {
			ledger.applySessionEvent(start(`b${i}`, "bash", { command }));
			const classified = classifyBashCommand(command);
			expect(classified.name).not.toContain(CANARY);
		});
		expectNoCanary(ledger);
	});

	it("Antigravity titles, detail, deny prefix, kind fallback, and output", () => {
		const ledger = new ActivityLedger();
		const activities: AntigravityToolActivity[] = [
			{ toolCallId: "g1", title: `SKC:read(/home/${CANARY}/x)`, status: "completed", output: CANARY },
			{ toolCallId: "g2", title: `SKC:bash(curl https://x/?token=${CANARY})`, status: "failed" },
			{ toolCallId: "g3", title: `SKC:mcp__srv__tool(${CANARY})`, status: "completed" },
			{ toolCallId: "g4", title: `Reading /home/${CANARY}/secret`, kind: "read", status: "completed" },
			{ toolCallId: "g5", title: `Auto-reviewed deny: SKC:bash(rm -rf /${CANARY})`, status: "failed" },
			{ toolCallId: "g6", title: `Auto-reviewed allow: SKC:bash(${CANARY})`, status: "completed" },
			{ toolCallId: "skc-acp-url-1", title: `SKC:read(memory://${CANARY})`, status: "completed" },
			{ toolCallId: "skc-acp-exec-1", title: `SKC:execute(${CANARY})`, status: "completed" },
			{ toolCallId: "skc-acp-search-1", title: `SKC:search(${CANARY})`, status: "completed" },
			{ toolCallId: "g7", title: `${CANARY} free text`, kind: `${CANARY} kind`, status: "completed" },
			{ toolCallId: "g8", title: `SKC:bash(${"x".repeat(5000)} ${CANARY})`, status: "completed" },
		];
		for (const activity of activities) {
			const classified = classifyAntigravityActivity(activity);
			expect(JSON.stringify(classified)).not.toContain(CANARY);
			ledger.applyAntigravityActivity(activity);
		}
		expectNoCanary(ledger);
	});

	it("hook customType, stream rule names, model ids with paths, user text", () => {
		const ledger = new ActivityLedger();
		const events: AgentSessionEvent[] = [
			{ type: "message_start", message: { role: "user", content: CANARY, timestamp: 3 } },
			hookMessage(`ext render ${CANARY}`, 1),
			hookMessage(`/plugins/${CANARY}/hook`, 2),
			hookMessage(`token=${CANARY}`, 3),
			{ type: "stream_rule_triggered", rules: [rule(`${CANARY} rule body`), rule(`/x/${CANARY}`)] },
			{ type: "message_start", message: assistant(`/Users/me/${CANARY}/models/llama-3.gguf`) },
			{ type: "message_end", message: assistant(`/Users/me/${CANARY}/models/llama-3.gguf`) },
			{ type: "message_start", message: assistant(`accounts/${CANARY}/models/qwen3`) },
			{ type: "message_end", message: assistant(`accounts/${CANARY}/models/qwen3`) },
			{ type: "message_end", message: assistant(`C:\\models\\${CANARY}\\x.gguf`) },
		];
		for (const event of events) ledger.applySessionEvent(event);
		expectNoCanary(ledger);
		expect(ledger.snapshot().feed.some(row => row.kind === "model-change")).toBe(true);
	});

	// F1 regression guard (fixed in station-classifier.ts; expected to pass).
	it("redirection-prefix paths and wrapper option arguments are not shown as command names", () => {
		const leaking = [
			`2>/tmp/${CANARY} echo hi`,
			`>/tmp/${CANARY} echo hi`,
			`</home/me/${CANARY} cat`,
			`exec 3>/tmp/${CANARY}`,
			`sudo -D /srv/${CANARY} rm x`,
			`sudo --user ${CANARY} rm x`,
			`env --unset ${CANARY} ls`,
			`timeout --signal ${CANARY} 5 ls`,
			`nice --adjustment ${CANARY} ls`,
			`xargs --replace ${CANARY} ls`,
		];
		const leaked = leaking.filter(command => classifyBashCommand(command).name.includes(CANARY));
		expect(leaked).toEqual([]);
		const ledger = new ActivityLedger();
		leaking.forEach((command, i) => {
			ledger.applySessionEvent(start(`leak${i}`, "bash", { command }));
		});
		expectNoCanary(ledger);
	});

	// The F1 fix must keep the shapes it was written for (regression guard; expected to pass).
	it("F1 fix holds for &>>, <>, nested wrappers, --opt=value, and redirections between assignments", () => {
		const fixed = [
			`&>>/tmp/${CANARY} ls`,
			`&>> /tmp/${CANARY} ls`,
			`<>/tmp/${CANARY} ls`,
			`3<>/tmp/${CANARY} ls`,
			`<<< ${CANARY} cat`,
			`>&/tmp/${CANARY} ls`,
			`A=1 2>/tmp/${CANARY} B=2 >/tmp/${CANARY} sudo ls`,
			`sudo -u root 2> /tmp/${CANARY} env X=1 timeout -s KILL 5 nice -n 10 ls`,
			`sudo env -u X timeout --signal=KILL 5 nice --adjustment=3 ls`,
			`sudo --user=${CANARY} ls`,
			`timeout --kill-after=${CANARY} 5 ls`,
			`command -v ${CANARY}`,
		];
		expect(fixed.filter(command => classifyBashCommand(command).name.includes(CANARY))).toEqual([]);
		expect(classifyBashCommand("sudo env timeout nice ls")).toEqual({ station: "files", name: "ls" as ActivityName });
	});

	// F1b regression guard (fixed in station-classifier.ts; expected to pass).
	it("noclobber, spaced <>/>&, {fd} redirections, glued operators, and bundled short options are not shown as command names", () => {
		const leaking = [
			`cat a >| /tmp/${CANARY}`,
			`ls >|/tmp/${CANARY}`,
			`<> /tmp/${CANARY} ls`,
			`>& /tmp/${CANARY} ls`,
			`exec {fd}>/tmp/${CANARY}`,
			`ls>/tmp/${CANARY}`,
			`cat</tmp/${CANARY}`,
			`ls&>/tmp/${CANARY}`,
			`sudo -iu ${CANARY} psql`,
			`sudo -Eu ${CANARY} ls`,
			`env -iu ${CANARY} ls`,
			`env -iC /srv/${CANARY} ls`,
			`xargs -0I ${CANARY} ls`,
			`timeout -vs ${CANARY} 5 ls`,
			`command -pv ${CANARY}`,
			`env -- A=/tmp/${CANARY} ls`,
		];
		const leaked = leaking.filter(command => classifyBashCommand(command).name.includes(CANARY));
		expect(leaked).toEqual([]);
		const ledger = new ActivityLedger();
		leaking.forEach((command, i) => {
			ledger.applySessionEvent(start(`leak-b${i}`, "bash", { command }));
		});
		expectNoCanary(ledger);
	});

	// The F1b fix must hold for fd close/dup, here-strings, quoted operators, attached option
	// arguments, and `--` followed by assignments (regression guard; expected to pass).
	it("F1b fix holds for <&-, >&-, {fd} dup, quoted operators, -uroot, --user=x, env -S'..', and -- VAR=x", () => {
		const fixed = [
			`2<&- ls`,
			`ls >&-`,
			`{v}<&- ls`,
			`{log}>>/tmp/${CANARY} ls`,
			`5<> /tmp/${CANARY} ls`,
			`ls 2>| /tmp/${CANARY}`,
			`cat <<< '${CANARY}' | grep x`,
			`'>' /tmp/${CANARY} ls`,
			`ls '>|' /tmp/${CANARY}`,
			`sudo -u${CANARY} ls`,
			`sudo -Eu${CANARY} ls`,
			`sudo --user=${CANARY} ls`,
			`sudo --us=${CANARY} ls`,
			`env -S'ls /x/${CANARY}'`,
			`env -0iu${CANARY} ls`,
			`sudo -E -- VAR=/x/${CANARY} ls`,
			`time -o/tmp/${CANARY} ls`,
			`exec -a${CANARY} ls`,
			`sudo -u root >/tmp/${CANARY} ls`,
			`nohup env A=/x/${CANARY} ls`,
		];
		expect(fixed.filter(command => classifyBashCommand(command).name.includes(CANARY))).toEqual([]);
	});

	// F1c regression guard (fixed in station-classifier.ts; expected to pass): array-assignment values,
	// arithmetic bodies, and a redirection word where a wrapper option argument is expected.
	it("array assignments, arithmetic, and redirections inside wrapper option lists are not shown as command names", () => {
		const leaking = [
			`paths=(/srv/${CANARY})`,
			`A=(/srv/${CANARY}) ls`,
			`x=$((${CANARY}+1))`,
			`((${CANARY}++))`,
			`x=$(( ${CANARY} * 2 )); ls`,
			`sudo -u >/dev/null ${CANARY} ls`,
			`sudo -u 2>/dev/null ${CANARY} ls`,
			`sudo --user >/dev/null ${CANARY} ls`,
			`env -u 2>/dev/null ${CANARY} ls`,
			`timeout -s >/dev/null ${CANARY} 5 ls`,
			`xargs -I >/dev/null ${CANARY} ls`,
			`sudo -u 2> /tmp/${CANARY} root ls`,
		];
		const leaked = leaking.filter(command => classifyBashCommand(command).name.includes(CANARY));
		expect(leaked).toEqual([]);
		const ledger = new ActivityLedger();
		leaking.forEach((command, i) => {
			ledger.applySessionEvent(start(`leak-c${i}`, "bash", { command }));
		});
		expectNoCanary(ledger);
	});

	// The F1c fix must hold for nested/unbalanced arithmetic, `+=` arrays, quoted parens, subshells,
	// and stacked redirections in wrapper option slots (regression guard; expected to pass).
	it("F1c fix holds for unbalanced $((, nested $( in arithmetic/arrays, += arrays, quoted parens, and stacked redirections", () => {
		const fixed = [
			`x=$((${CANARY}+1`,
			`x=$(( $(curl /x/${CANARY}) ))`,
			`echo "$((${CANARY}"`,
			`echo "$(( ")" ))" /x/${CANARY}`,
			`x=$(( (${CANARY}+1) * (2) ))`,
			`((i++)); ls /x/${CANARY}`,
			`a=( $(curl /x/${CANARY}) )`,
			`a+=( /x/${CANARY} ) ls`,
			`a=( "(" /x/${CANARY} ); ls`,
			`a=( ")" /x/${CANARY} ); ls`,
			`a=( ')' /x/${CANARY} ); ls`,
			`a=( "$(echo ")")" /x/${CANARY} ); ls`,
			`a=( # (x)\n/x/${CANARY}\n); ls`,
			`( (ls /x/${CANARY}) )`,
			`((ls /x/${CANARY}) )`,
			`sudo -u 2>/dev/null >/dev/null root ls`,
			`sudo -u &>/tmp/${CANARY} root ls`,
			`sudo -u >/tmp/${CANARY} 2>/x/${CANARY}`,
			`sudo -u {fd}>/tmp/${CANARY} root ls`,
		];
		expect(fixed.filter(command => classifyBashCommand(command).name.includes(CANARY))).toEqual([]);
	});

	// F1d regression guard (fixed in station-classifier.ts; expected to pass): skipParens honours
	// escapes, quotes inside a nested `$(..)`, and comments, so an escaped `\)`, a `)` in a `# comment`,
	// or `$(printf ')')` inside an array value no longer closes the array early.
	it("escaped, commented, and substituted ) inside array values do not end the array early", () => {
		const leaking = [
			`a=( \\) /x/${CANARY} ); ls`,
			`a=( # note )\n/x/${CANARY}\n); ls`,
			`a=( # 1) ${CANARY}\n/x/y\n); ls`,
			`a=( $(printf ')') /x/${CANARY} ); ls`,
			`a=( $(echo ")") /x/${CANARY} )`,
		];
		const leaked = leaking.filter(command => classifyBashCommand(command).name.includes(CANARY));
		expect(leaked).toEqual([]);
		const ledger = new ActivityLedger();
		leaking.forEach((command, i) => {
			ledger.applySessionEvent(start(`leak-d${i}`, "bash", { command }));
		});
		expectNoCanary(ledger);
	});

	// F1e regression guard (fixed in station-classifier.ts; expected to pass): skipParens fails closed on
	// escapes, quotes, comments, backticks, and `$(`/`${`/`$'`, and `$'..'` / `>|` are recognised only at
	// the source positions of an unquoted, unescaped `$` / `>` (not after `\$`, `$$`, or `\\>`).
	it("escaped blanks before #, ANSI-C quotes in arrays, \\$'..', $$'..', and \\\\>| do not expose arguments", () => {
		const leaking = [
			`a=( x\\ #y ); ls '\n) /x/${CANARY} '`,
			`a=( $'\\')' x' /x/${CANARY} '); ls`,
			`ls \\$'\\';ls ';/x/${CANARY}'`,
			`ls $$'\\';ls ';/x/${CANARY}'`,
			`ls \\\\>|/x/${CANARY}`,
			`ls \\\\\\\\>|/x/${CANARY}`,
		];
		const leaked = leaking.filter(command => classifyBashCommand(command).name.includes(CANARY));
		expect(leaked).toEqual([]);
		const ledger = new ActivityLedger();
		leaking.forEach((command, i) => {
			ledger.applySessionEvent(start(`leak-e${i}`, "bash", { command }));
		});
		expectNoCanary(ledger);
	});

	// F1f regression guard (fixed in station-classifier.ts; expected to pass): real line continuations
	// are removed before scanning, so `>\<NL>|` is `>|`, `$\<NL>'..'` is ANSI-C, `<\<NL><EOF` is a
	// heredoc, and `"$\<NL>(..)"` is a substitution; with any continuation, reading stops at `<<`.
	it("a backslash-newline inside >|, $'..', <<, and \"$(..)\" does not expose arguments", () => {
		const leaking = [
			`ls >\\\n|/x/${CANARY}`,
			`ls 2>\\\n|/x/${CANARY}`,
			`ls $\\\n'\\';/x/${CANARY};'`,
			`ls $\\\n\\\n'\\';/x/${CANARY};'`,
			`cat <\\\n<EOF\n/x/${CANARY}\nEOF`,
			`ls "$\\\n(echo "; /x/${CANARY} ;")"`,
			`ls "$\\\n(( 1 + "; /x/${CANARY} ;" ))"`,
		];
		const leaked = leaking.filter(command => classifyBashCommand(command).name.includes(CANARY));
		expect(leaked).toEqual([]);
		const ledger = new ActivityLedger();
		leaking.forEach((command, i) => {
			ledger.applySessionEvent(start(`leak-f${i}`, "bash", { command }));
		});
		expectNoCanary(ledger);
	});

	// F1g regression guard (fixed in station-classifier.ts; expected to pass): any `<<` makes the name
	// fall back to `bash` (UNTRUSTED_NAME_PATTERN), so a heredoc body that crosses a `( .. )` subshell
	// or an array value can no longer surface as the command name.
	it("heredoc bodies that cross a ( .. ) subshell or an array value do not expose their first word", () => {
		const leaking = [
			`(cat <<EOF)\n/x/${CANARY}\nEOF`,
			`( cat <<EOF )\n/x/${CANARY}\nEOF\nls`,
			`cat <<EOF; (\n/x/${CANARY}\nEOF\nls)`,
			`cat <<EOF; ( ls\n/x/${CANARY}\nEOF\n)`,
			`cat <<EOF; a=( x\n) /x/${CANARY}\nEOF\n); ls`,
		];
		const leaked = leaking.filter(command => classifyBashCommand(command).name.includes(CANARY));
		expect(leaked).toEqual([]);
		const ledger = new ActivityLedger();
		leaking.forEach((command, i) => {
			ledger.applySessionEvent(start(`leak-g${i}`, "bash", { command }));
		});
		expectNoCanary(ledger);
	});

	// F1h regression guard (fixed in station-classifier.ts; expected to pass): `${`, `$[`, any char
	// outside printable ASCII/tab/newline (CR included), an unquoted `{`/`}` word, and a `(` glued to a
	// started word make the name fall back to `bash`, so constructs bash reads as one word while the
	// scanner splits them can no longer surface an argument, assignment value, option argument, or
	// redirect target as the command name.
	it("brace words, parameter expansions with blanks or operators, $[..], and CR inside a word do not expose arguments", () => {
		const leaking = [
			`ls { /x/${CANARY}`,
			`ls } /x/${CANARY}`,
			`ls \\{ /x/${CANARY}`,
			`bash -c 'ls { /x/${CANARY}'`,
			`ls \${x:- } /x/${CANARY}`,
			`ls \${x:+ } /x/${CANARY}`,
			`ls \${x:-;} /x/${CANARY}`,
			`ls \${x:-|} /x/${CANARY}`,
			`ls \${x:-&} /x/${CANARY}`,
			`ls \${x:-)} /x/${CANARY}`,
			`ls \${x:-(/x/${CANARY})}`,
			`x=$[1;/x/${CANARY} ]`,
			`x=1\r/x/${CANARY} ls`,
			`timeout 5\r/x/${CANARY} ls`,
			`2>a\r/x/${CANARY} ls`,
		];
		const leaked = leaking.filter(command => classifyBashCommand(command).name.includes(CANARY));
		expect(leaked).toEqual([]);
		const ledger = new ActivityLedger();
		leaking.forEach((command, i) => {
			ledger.applySessionEvent(start(`leak-h${i}`, "bash", { command }));
		});
		expectNoCanary(ledger);
	});

	// F1i regression guard (fixed by the DISPLAYED_COMMANDS allowlist in station-classifier.ts; expected
	// to pass): a `$(..)` / backtick command word, quoted or escaped assignment- and redirection-shaped
	// prefix words, GNU-time options on the reserved word `time`, `env -S STRING`, and `sudo -l CMD` may
	// still be misread by the scanner, but the misread word is never a displayed command name, so the
	// name falls back to `bash`. Bash accepts each form and never runs the canary (f1h-fix-attack-probe).
	it("command substitution as the command word, quoted prefix words, time options, env -S, and sudo -l do not expose arguments", () => {
		const leaking = [
			`$(ls) /x/${CANARY}`,
			`\`ls\` /x/${CANARY}`,
			`$(ls)/x/${CANARY}`,
			`ls; $(ls) /x/${CANARY}`,
			`x=1 $(ls) /x/${CANARY}`,
			`env $(ls) /x/${CANARY}`,
			`$(ls) -t${CANARY}`,
			`"x=1" /x/${CANARY}`,
			`x\\=1 /x/${CANARY}`,
			`'>a' /x/${CANARY}`,
			`\\>a /x/${CANARY}`,
			`"2>&1" /x/${CANARY}`,
			`time -v /x/${CANARY}`,
			`time -f %e /x/${CANARY}`,
			`time "-p" /x/${CANARY}`,
			`env -S ls /x/${CANARY}`,
			`env --split-string=ls /x/${CANARY}`,
			`sudo -l /x/${CANARY}`,
		];
		const leaked = leaking.filter(command => classifyBashCommand(command).name.includes(CANARY));
		expect(leaked).toEqual([]);
		const ledger = new ActivityLedger();
		leaking.forEach((command, i) => {
			ledger.applySessionEvent(start(`leak-i${i}`, "bash", { command }));
		});
		expectNoCanary(ledger);
	});

	// Allowlist hold (ninth pass; expected to pass): a word outside the fixed command list is never a
	// name, wherever the scanner places it, and `-c` counts only before the script file.
	it("only listed command names are shown; -c after a script file is an argument", () => {
		const words = [
			CANARY,
			`/x/${CANARY}`,
			`-t${CANARY}`,
			`'${CANARY}'`,
			`$(${CANARY})`,
			`\\${CANARY}`,
			"x=1",
			"time",
			"-v",
			"env",
			"-S",
			"$(ls)",
			"'>a'",
			"sudo",
			"-l",
			";",
			"|",
			"bash",
			"-c",
		];
		for (const a of words) {
			for (const b of words) {
				for (const c of words) {
					expect(classifyBashCommand(`${a} ${b} ${c}`).name).not.toContain(CANARY);
				}
			}
		}
		expect(classifyBashCommand("bash run.sh -c 'curl x'")).toEqual({ station: "shell", name: "bash" } as never);
		expect(classifyBashCommand("bash -- -c 'curl x'")).toEqual({ station: "shell", name: "bash" } as never);
		expect(classifyBashCommand("bash -O extglob -c 'curl x'")).toEqual({ station: "network", name: "curl" } as never);
		expect(classifyBashCommand("bash --rcfile rc -c 'curl x'")).toEqual({
			station: "network",
			name: "curl",
		} as never);
	});
});

// ---------------------------------------------------------------------------
// AC24 classifier robustness
// ---------------------------------------------------------------------------

describe("red-team AC24: classifier never throws and stays fast", () => {
	const hostile: Array<[string, string]> = [
		["10k chars", `curl ${"a".repeat(10_000)}`],
		["1MB", `ls ${"b ".repeat(512 * 1024)}`],
		["1000 nested $(", `${"$(".repeat(1000)}curl x${")".repeat(1000)}`],
		["1000 unclosed $(", "$(".repeat(1000)],
		["1000 nested backticks", "`".repeat(1000)],
		["1000 subshells", `${"(".repeat(1000)}ls`],
		["unbalanced double", `echo "a 'b $(c "d`],
		["unbalanced single", `echo 'a "b`],
		["lone backslash", "\\"],
		["heredoc without delimiter", "cat <<"],
		["heredoc stripped never closed", `cat <<-X\n${"\tline\n".repeat(5000)}`],
		["NUL bytes", `l\u0000s \u0000 | cu\u0000rl`],
		["ANSI", "\u001b[31mcurl\u001b[0m https://x; \u001b]52;c;ZXZpbA==\u0007ls"],
		["C1 controls", "\u009bcurl\u0085ls\u008d"],
		["RTL override", "\u202ecurl\u202c https://x"],
		["CJK command", "検索 --x | 리스트"],
		["emoji command", "🚀deploy && 🔥"],
		["only separators", ";;;|||&&&\n\n\n"],
		["2000 segments", "ls;".repeat(2000)],
		["empty", ""],
		["whitespace", " \t\r\n "],
		["redirect soup", "<<<<<<>>>>>>&&&&>&<&"],
	];
	for (const [label, command] of hostile) {
		it(`classifyBashCommand: ${label}`, () => {
			const result = classifyBashCommand(command);
			expect(["shell", "files", "network"]).toContain(result.station);
			expect(result.name).toMatch(/^[A-Za-z0-9_.+:@-]{1,32}$/);
		});
	}

	it("tool names and args of hostile shape", () => {
		const names = [
			"",
			"\u001b[2Jread",
			"mcp__",
			"mcp____",
			"mcp__\u202eevil__x",
			"mcp__検索__ツール",
			"x".repeat(10_000),
			"🚀",
			"read\u0000",
		];
		const cyclic: Record<string, unknown> = {};
		cyclic.self = cyclic;
		const argsList: unknown[] = [
			undefined,
			null,
			42,
			"str",
			[],
			cyclic,
			{ path: 7 },
			{ paths: [null] },
			{ path: "\u0000://x" },
			{ command: null },
		];
		for (const name of names) {
			for (const args of argsList) {
				const result = classifyToolCall(name, args);
				expect(result.name).toMatch(/^[A-Za-z0-9_.+:@-]{1,32}(?:\/[A-Za-z0-9_.+:@-]{1,32})?$/);
			}
		}
		expect(classifyToolCall("bash", { command: "x".repeat(1024 * 1024) })).toMatchObject({
			station: "shell",
			name: "bash",
		});
	});

	it("toActivityName rejects RTL/CJK/emoji/control/ANSI names", () => {
		for (const raw of ["\u202eabc", "検索", "리스트", "🔥", "a b", "a/b", "x".repeat(33)]) {
			expect(toActivityName(raw, "fallback")).toBe("fallback" as ActivityName);
		}
		expect(toActivityName("\u001b[31mred\u001b[0m", "f")).toBe("red" as ActivityName);
		// Control bytes are stripped by sanitizeText, never kept.
		expect(toActivityName("a\u0000b\u0007", "f")).toBe("ab" as ActivityName);
	});

	it("Antigravity classification with hostile titles and kinds", () => {
		const titles = [
			"",
			"SKC:",
			"SKC:(",
			`SKC:bash(${"$(".repeat(1000)}`,
			"\u0000",
			"Auto-reviewed deny: ",
			"x".repeat(100_000),
		];
		for (const title of titles) {
			for (const kind of [undefined, "", "\u001b[31m", "検索", "x".repeat(100)]) {
				const result = classifyAntigravityActivity({ toolCallId: "\u0000", title, kind, status: "completed" });
				if (result.status !== "ignored") expect(result.name).toMatch(/^[A-Za-z0-9_.+:@-]{1,32}$/);
			}
		}
	});
});

// ---------------------------------------------------------------------------
// Ledger caps
// ---------------------------------------------------------------------------

function reduceAll(events: Iterable<ActivityEvent>, state: ActivityState = INITIAL_ACTIVITY_STATE): ActivityState {
	let next = state;
	for (const event of events) next = reduceActivity(next, event);
	return next;
}

describe("red-team ledger caps stay bounded", () => {
	const shell = "bash" as ActivityName;

	it("300 concurrent running calls keep internal lists bounded", () => {
		const state = reduceAll(
			Array.from(
				{ length: 300 },
				(_, i): ActivityEvent => ({ type: "call_start", callId: `r${i}`, station: "shell", name: shell }),
			),
		);
		expect(state.running.length).toBeLessThanOrEqual(256);
		const ended = reduceAll(
			Array.from(
				{ length: 300 },
				(_, i): ActivityEvent => ({
					type: "call_end",
					callId: `r${i}`,
					station: "shell",
					name: shell,
					failed: false,
					background: false,
				}),
			),
			state,
		);
		expect(ended.running.length).toBe(0);
		expect(ended.endedIds.length).toBeLessThanOrEqual(256);
		expect(ended.feed.length).toBeLessThanOrEqual(64);
	});

	// F2 regression guard (FIFO end order, the shape the fix targeted; expected to pass).
	it("300 concurrent calls that all end are counted once each", () => {
		const ledger = new ActivityLedger();
		for (let i = 0; i < 300; i++)
			ledger.apply({ type: "call_start", callId: `c${i}`, station: "shell", name: shell });
		for (let i = 0; i < 300; i++) {
			ledger.apply({
				type: "call_end",
				callId: `c${i}`,
				station: "shell",
				name: shell,
				failed: false,
				background: false,
			});
		}
		expect(ledger.snapshot().stations.shell.total).toBe(300);
	});

	// F2b regression guard (fixed in activity-ledger.ts; expected to pass): over-cap starts are
	// dropped uncounted and counted once at their end, whatever the end order.
	for (const [label, count, reverse] of [
		["300 concurrent calls ending in reverse order", 300, true],
		["257 concurrent calls ending in reverse order", 257, true],
		["600 concurrent calls ending in start order", 600, false],
	] as const) {
		it(`${label} are counted once each`, () => {
			const ledger = new ActivityLedger();
			const ids = Array.from({ length: count }, (_, i) => `c${i}`);
			for (const callId of ids) ledger.apply({ type: "call_start", callId, station: "shell", name: shell });
			for (const callId of reverse ? ids.toReversed() : ids) {
				ledger.apply({ type: "call_end", callId, station: "shell", name: shell, failed: false, background: false });
			}
			expect(ledger.snapshot().stations.shell.total).toBe(count);
		});
	}

	// F2b fix regression guard (expected to pass): over-cap calls mixing background ends, settles,
	// duplicate starts, and agent_end before the over-cap ends are each counted once.
	it("over-cap background ends, settles, duplicate starts, and agent_end count each call once", () => {
		const ids = Array.from({ length: 300 }, (_, i) => `m${i}`);
		const startEv = (callId: string): ActivityEvent => ({
			type: "call_start",
			callId,
			station: "shell",
			name: shell,
		});
		const endEv = (callId: string, background = false): ActivityEvent => ({
			type: "call_end",
			callId,
			station: "shell",
			name: shell,
			failed: false,
			background,
		});
		const settleEv = (callId: string): ActivityEvent => ({ type: "call_settle", callId, failed: false });
		const orderings: ActivityEvent[][] = [
			[...ids.map(startEv), ...ids.map(id => endEv(id, true)), ...ids.toReversed().map(settleEv)],
			[...ids.map(startEv), ...ids.toReversed().map(id => endEv(id, true)), ...ids.map(settleEv)],
			[
				...ids.map(startEv),
				...ids.slice(0, 10).map(id => endEv(id)),
				...ids.slice(256).map(startEv),
				...ids.slice(10).map(id => endEv(id)),
			],
			[...ids.map(startEv), ...ids.map(startEv), ...ids.map(id => endEv(id))],
			[...ids.map(startEv), { type: "agent_end" }, ...ids.map(id => endEv(id))],
			[
				...ids.map(startEv),
				...ids.slice(256).map(id => endEv(id)),
				{ type: "agent_end" },
				...ids.slice(0, 256).map(id => endEv(id)),
			],
			[
				...ids.map(startEv),
				...ids.slice(256).map(id => endEv(id, true)),
				...ids.slice(256).map(settleEv),
				...ids.slice(0, 256).map(id => endEv(id)),
			],
		];
		const totals = orderings.map(events => {
			const ledger = new ActivityLedger();
			for (const event of events) ledger.apply(event);
			const station = ledger.snapshot().stations.shell;
			return [station.total, station.running];
		});
		expect(totals).toEqual(orderings.map(() => [300, 0]));
	});

	// F2c regression guard (fixed via the clearedIds window in activity-ledger.ts; expected to pass):
	// late ends after agent_end with more than 256 ids passing through endedIds first count once.
	for (const [label, expected, build] of [
		[
			"300 calls, agent_end, then late ends in reverse order",
			300,
			(): ActivityEvent[] => {
				const ids = Array.from({ length: 300 }, (_, i) => `l${i}`);
				return [
					...ids.map((callId): ActivityEvent => ({ type: "call_start", callId, station: "shell", name: shell })),
					{ type: "agent_end" },
					...ids.toReversed().map(
						(callId): ActivityEvent => ({
							type: "call_end",
							callId,
							station: "shell",
							name: shell,
							failed: false,
							background: false,
						}),
					),
				];
			},
		],
		[
			"200 calls, agent_end, 100 new calls, then 200 late ends",
			300,
			(): ActivityEvent[] => {
				const late = Array.from({ length: 200 }, (_, i) => `a${i}`);
				const next = Array.from({ length: 100 }, (_, i) => `b${i}`);
				const endOf = (callId: string): ActivityEvent => ({
					type: "call_end",
					callId,
					station: "shell",
					name: shell,
					failed: false,
					background: false,
				});
				return [
					...late.map((callId): ActivityEvent => ({ type: "call_start", callId, station: "shell", name: shell })),
					{ type: "agent_end" },
					...next.flatMap((callId): ActivityEvent[] => [
						{ type: "call_start", callId, station: "shell", name: shell },
						endOf(callId),
					]),
					...late.map(endOf),
				];
			},
		],
	] as const) {
		it(`${label} counts each call once`, () => {
			const ledger = new ActivityLedger();
			for (const event of build()) ledger.apply(event);
			expect(ledger.snapshot().stations.shell.total).toBe(expected);
		});
	}

	// The F2c fix must hold for late background ends + settles, repeated agent_end, duplicate late ends,
	// restarts of cleared ids, reset around agent_end, and a 500-call burst before the late ends.
	it("cleared ids with late background ends, settles, agent_end twice, duplicates, and reset count each call once", () => {
		const ids = (n: number, prefix: string): string[] => Array.from({ length: n }, (_, i) => `${prefix}${i}`);
		const startEv = (callId: string): ActivityEvent => ({
			type: "call_start",
			callId,
			station: "shell",
			name: shell,
		});
		const endEv = (callId: string, background = false): ActivityEvent => ({
			type: "call_end",
			callId,
			station: "shell",
			name: shell,
			failed: false,
			background,
		});
		const settleEv = (callId: string): ActivityEvent => ({ type: "call_settle", callId, failed: false });
		const n300 = ids(300, "n");
		const a200 = ids(200, "a");
		const cases: Array<[number, ActivityEvent[]]> = [
			[
				300,
				[...n300.map(startEv), { type: "agent_end" }, ...n300.map(id => endEv(id, true)), ...n300.map(settleEv)],
			],
			[
				300,
				[
					...n300.map(startEv),
					{ type: "agent_end" },
					...n300.toReversed().map(id => endEv(id, true)),
					...n300.toReversed().map(settleEv),
				],
			],
			[
				300,
				[
					...n300.map(startEv),
					{ type: "agent_end" },
					{ type: "agent_end" },
					...n300.toReversed().map(id => endEv(id)),
				],
			],
			[
				200,
				[
					...a200.map(startEv),
					{ type: "agent_end" },
					...a200.map(startEv),
					{ type: "agent_end" },
					...a200.map(id => endEv(id)),
				],
			],
			[
				200,
				[...a200.map(startEv), { type: "agent_end" }, ...a200.map(id => endEv(id)), ...a200.map(id => endEv(id))],
			],
			[
				200,
				[...a200.map(startEv), { type: "agent_end" }, ...a200.flatMap(id => [endEv(id), startEv(id), endEv(id)])],
			],
			[
				200,
				[
					...a200.map(startEv),
					...a200.slice(0, 100).map(id => endEv(id, true)),
					{ type: "agent_end" },
					...a200.slice(100).map(id => endEv(id)),
					...a200.slice(0, 100).map(settleEv),
				],
			],
			[200, [...a200.map(startEv), { type: "reset" }, { type: "agent_end" }, ...a200.map(id => endEv(id))]],
			[
				700,
				[
					...a200.map(startEv),
					{ type: "agent_end" },
					...ids(500, "u").flatMap(id => [startEv(id), endEv(id)]),
					...a200.map(id => endEv(id)),
				],
			],
		];
		const totals = cases.map(([, events]) => {
			const ledger = new ActivityLedger();
			for (const event of events) ledger.apply(event);
			const station = ledger.snapshot().stations.shell;
			return [station.total, station.running];
		});
		expect(totals).toEqual(cases.map(([expected]) => [expected, 0]));
	});

	it("300 Antigravity ids and 100 hook signatures stay within their windows", () => {
		const state = reduceAll([
			...Array.from(
				{ length: 300 },
				(_, i): ActivityEvent => ({
					type: "antigravity",
					callId: `g${i}`,
					failed: false,
					station: "files",
					name: "read" as ActivityName,
				}),
			),
			...Array.from(
				{ length: 100 },
				(_, i): ActivityEvent => ({
					type: "hook",
					signature: `sig${i}`,
					name: "hook" as ActivityName,
				}),
			),
		]);
		expect(state.antigravityIds.length).toBeLessThanOrEqual(256);
		expect(state.hookSignatures.length).toBeLessThanOrEqual(64);
		expect(state.feed.length).toBeLessThanOrEqual(64);
		expect(state.tallies.files.total).toBe(300);
		expect(state.tallies.hooks.total).toBe(100);
		// Recent duplicates are still suppressed.
		const again = reduceAll(
			[
				{ type: "antigravity", callId: "g299", failed: false, station: "files", name: "read" as ActivityName },
				{ type: "hook", signature: "sig99", name: "hook" as ActivityName },
			],
			state,
		);
		expect(again).toBe(state);
	});

	it("10k mixed events keep the snapshot small", () => {
		const ledger = new ActivityLedger();
		for (let i = 0; i < 10_000; i++) {
			ledger.applySessionEvent(
				start(`m${i}`, i % 3 === 0 ? "bash" : "read", { command: `curl x${i}`, path: `/x/${i}` }),
			);
			if (i % 2 === 0) ledger.applySessionEvent(end(`m${i}`, "read", i % 7 === 0));
		}
		const snapshot = ledger.snapshot();
		expect(snapshot.feed.length).toBeLessThanOrEqual(16);
		expect(JSON.stringify(snapshot).length).toBeLessThan(8_000);
	});
});

// ---------------------------------------------------------------------------
// AC5 / AC22-iii: pane width and budget extremes, ANSI injection
// ---------------------------------------------------------------------------

function busyLedger(): ActivityLedger {
	const ledger = new ActivityLedger();
	const long = "a".repeat(32);
	for (let i = 0; i < 1200; i++) {
		ledger.applySessionEvent(start(`w${i}`, i % 2 ? long : "bash", { command: `curl ${i}` }));
		if (i % 3 !== 0) ledger.applySessionEvent(end(`w${i}`, "x", i % 5 === 0));
	}
	ledger.applySessionEvent({ type: "message_start", message: assistant("p/model-a") });
	ledger.applySessionEvent({ type: "message_end", message: assistant("p/model-a") });
	ledger.applySessionEvent({ type: "message_end", message: assistant(`p/${"b".repeat(32)}`) });
	ledger.setActiveSubagentCount(1e9);
	return ledger;
}

describe("red-team AC5/AC22: width and budget extremes", () => {
	const widths = [0, 1, 29, 30, 35, 36, 37, 200];
	const budgets = [0, -1, -1e9, Number.NaN, 1, 2, 3, 8, 9, 11, 12, 25, 1e6, Number.POSITIVE_INFINITY];
	const terminalRows = [0, 24, 30, 48, Number.NaN, 1e9];
	// The ASCII assertions below need English labels; another file may have left a CJK locale.
	const previousLang = getLanguage();
	beforeEach(() => setLanguage("en"));
	afterEach(() => setLanguage(previousLang));

	it("pane rows never exceed width or budget", () => {
		const ledger = busyLedger();
		for (const ascii of [false, true]) {
			const theme: ActivityMapTheme = { ...plainTheme, getSymbolPreset: () => (ascii ? "ascii" : "unicode") };
			for (const width of widths) {
				for (const rowBudget of budgets) {
					const cap = Number.isNaN(rowBudget) || rowBudget < 0 ? 0 : rowBudget;
					for (const rows of terminalRows) {
						const pane = new ActivityMapPane(ledger, theme, {
							getContextUsage: () => ({ percent: Number.NaN, contextWindow: -1 }),
						});
						const lines = pane.render(width, { rowBudget, terminalRows: rows });
						expect(lines.length).toBeLessThanOrEqual(Math.min(cap, 25));
						for (const line of lines) {
							expect(visibleWidth(line)).toBeLessThanOrEqual(width);
							if (ascii) expect(line).not.toMatch(/[^\x20-\x7e]/);
						}
					}
					for (const layout of ["rows", "map"] as const) {
						const lines = renderActivityPane(ledger.snapshot(), width, layout, theme, { rowBudget });
						expect(lines.length).toBeLessThanOrEqual(Math.min(cap, 25));
						for (const line of lines) expect(visibleWidth(line)).toBeLessThanOrEqual(width);
					}
				}
			}
		}
	});

	it("host keeps the transcript row count and terminal width for hostile rowsBelow values", () => {
		const ledger = busyLedger();
		const hostTheme = { fg: (_color: "dim", text: string) => text, boxSharp: { vertical: "│" } };
		for (const leftRows of [0, 1, 5, 40]) {
			const left: Component = {
				render: width =>
					Array.from({ length: leftRows }, (_, i) => `${i}`.padEnd(width, "x").slice(0, Math.max(0, width))),
				invalidate: () => {},
			};
			for (const rowsBelow of [undefined, Number.NaN, -50, 0, 3, 1e9, Number.POSITIVE_INFINITY]) {
				for (const rows of [0, 24, 36, Number.NaN]) {
					const split = new SidePaneSplitViewComponent(left, hostTheme, {
						getRowsBelow: () => rowsBelow,
						getTerminalRows: () => rows,
					});
					split.setPane(new ActivityMapPane(ledger, plainTheme));
					for (const width of [0, 1, 29, 64, 65, 80, 120, 200]) {
						const lines = split.render(width);
						expect(lines.length).toBe(leftRows);
						for (const line of lines) expect(visibleWidth(line)).toBeLessThanOrEqual(width);
						if (rowsBelow === undefined && split.effectivePaneVisible(width)) {
							// Unknown budget: zero pane rows, every line ends right after the separator.
							for (const line of lines) expect(line.endsWith(" │ ")).toBe(true);
						}
					}
				}
			}
		}
	});

	it("names carrying ANSI/OSC/control payloads never leak escape bytes into rows", () => {
		const ledger = new ActivityLedger();
		const payloads = [
			"\u001b]52;c;ZXZpbA==\u0007",
			"\u001b[2J\u001b[H",
			"\u001b]8;;https://evil\u0007x\u001b]8;;\u0007",
			"\u009b31m",
			"\r\noverwrite",
			"\u0007\u0008\u007f",
		];
		payloads.forEach((payload, i) => {
			ledger.applySessionEvent(start(`ansi${i}`, `tool${payload}`, {}));
			ledger.applySessionEvent(start(`ansib${i}`, "bash", { command: `${payload}curl x; ls${payload}` }));
			ledger.applySessionEvent(hookMessage(`hook${payload}`, 100 + i));
			ledger.applySessionEvent({ type: "stream_rule_triggered", rules: [rule(`r${payload}`)] });
			ledger.applySessionEvent({ type: "message_end", message: assistant(`p/m${payload}${i}`) });
			ledger.applyAntigravityActivity({
				toolCallId: `ag${i}`,
				title: `SKC:tool${payload}(x)`,
				kind: `read${payload}`,
				status: "failed",
			});
		});
		const rendered = renderEverything(ledger);
		expect(rendered).not.toContain("\u001b");
		for (const line of rendered.split("\n")) expect(line).not.toMatch(CONTROL_CHARS);
		expect(JSON.stringify(ledger.snapshot())).not.toMatch(/\\u001b|\\u009b/);

		// Defense in depth: even a forged (brand-bypassing) name cannot smuggle escapes into rows.
		const forged = new ActivityLedger();
		forged.apply({
			type: "call_start",
			callId: "f",
			station: "shell",
			name: `\u001b[2J\u001b]52;c;x\u0007evil` as ActivityName,
		});
		forged.apply({
			type: "call_end",
			callId: "g",
			station: "files",
			name: "a\r\nb\u0000" as ActivityName,
			failed: true,
			background: false,
		});
		const forgedRows = renderEverything(forged);
		expect(forgedRows).not.toContain("\u001b");
		for (const line of forgedRows.split("\n")) expect(line).not.toMatch(CONTROL_CHARS);
	});
});

// ---------------------------------------------------------------------------
// AC12(f) static guarantee
// ---------------------------------------------------------------------------

describe("red-team AC12f: no timers or render requests in pane/ledger/classifier", () => {
	it("sources contain none of the forbidden scheduling calls", async () => {
		const root = path.join(import.meta.dir, "../src/modes");
		for (const file of [
			"components/activity-map-pane.ts",
			"activity/activity-ledger.ts",
			"activity/station-classifier.ts",
		]) {
			const source = await Bun.file(path.join(root, file)).text();
			expect(source.length).toBeGreaterThan(1000);
			expect(source).not.toMatch(
				/setTimeout|setInterval|requestRender|registerAnimationCallback|setImmediate|nextTick|queueMicrotask/,
			);
		}
	});
});

// ---------------------------------------------------------------------------
// InteractiveMode: toggle races (AC2/AC3/AC16) and render delivery (AC13b)
// ---------------------------------------------------------------------------

function forceTerminalSize(mode: InteractiveMode, columns: number, rows: number): void {
	Object.defineProperty(mode.ui.terminal, "columns", { configurable: true, get: () => columns });
	Object.defineProperty(mode.ui.terminal, "rows", { configurable: true, get: () => rows });
}

describe("red-team InteractiveMode wiring", () => {
	let tempDir: TempDir;
	let authStorage: AuthStorage;
	let session: AgentSession;
	let mode: InteractiveMode;
	let listeners: AgentSessionEventListener[];

	beforeAll(() => {
		initTheme();
	});

	beforeEach(async () => {
		resetSettingsForTest();
		tempDir = TempDir.createSync("@activity-map-redteam-");
		await Settings.init({ inMemory: true, cwd: tempDir.path() });
		authStorage = await AuthStorage.create(path.join(tempDir.path(), "testauth.db"));
		const modelRegistry = new ModelRegistry(authStorage);
		const model = modelRegistry.find("anthropic", "claude-sonnet-4-5");
		if (!model) throw new Error("Expected claude-sonnet-4-5 to exist in registry");
		session = new AgentSession({
			agent: new Agent({ initialState: { model, systemPrompt: ["Test"], tools: [], messages: [] } }),
			sessionManager: SessionManager.create(tempDir.path(), tempDir.path()),
			settings: Settings.isolated(),
			modelRegistry,
		});
		mode = new InteractiveMode(session, "test");
		listeners = [];
		const subscribe = session.subscribe.bind(session);
		vi.spyOn(session, "subscribe").mockImplementation(listener => {
			listeners.push(listener);
			return subscribe(listener);
		});
		vi.spyOn(getAntigravityAcpRuntime(), "setUiHooks").mockImplementation(() => {});
		vi.spyOn(mode.ui, "start").mockImplementation(() => {});
		vi.spyOn(KeybindingsManager, "create").mockImplementation(() => KeybindingsManager.inMemory());
		forceTerminalSize(mode, 120, 40);
		mode.settings.set("irc.enabled", true);
		mode.settings.set("irc.sidebar.enabled", true);
	});

	afterEach(async () => {
		vi.restoreAllMocks();
		mode?.stop();
		await session?.dispose();
		authStorage?.close();
		tempDir?.removeSync();
		resetSettingsForTest();
	});

	async function emit(event: AgentSessionEvent): Promise<void> {
		for (const listener of listeners) await listener(event);
	}

	function splitViews(): SidePaneSplitViewComponent[] {
		return mode.ui.children.filter(
			(child): child is SidePaneSplitViewComponent => child instanceof SidePaneSplitViewComponent,
		);
	}

	function checkInvariants(activityMode: string): void {
		const splits = splitViews();
		expect(splits).toHaveLength(1);
		const pane = splits[0]!.pane;
		expect(pane === null || pane instanceof ActivityMapPane || pane instanceof IrcSidebarPane).toBe(true);
		expect(mode.isActivityMapEffective()).toBe(pane instanceof ActivityMapPane);
		expect(mode.captureIrcArrivalSnapshot().panelVisible).toBe(pane instanceof IrcSidebarPane);
		if (activityMode === "off") {
			expect(pane instanceof ActivityMapPane).toBe(false);
			expect(mode.activityLedger).toBeUndefined();
		} else {
			expect(mode.activityLedger).toBeDefined();
		}
		for (const line of splits[0]!.render(120)) expect(visibleWidth(line)).toBeLessThanOrEqual(120);
	}

	it("rapid IRC/activity toggles, resets, and settings flips keep exactly one consistent pane", async () => {
		await mode.init();
		let seed = 0x9d41;
		const random = (): number => {
			seed = (seed * 1103515245 + 12345) & 0x7fffffff;
			return seed / 0x7fffffff;
		};
		let activityMode = "on";
		for (let step = 0; step < 400; step++) {
			const roll = random();
			if (roll < 0.35) mode.toggleActivityMap();
			else if (roll < 0.7) mode.toggleIrcSidebar();
			else if (roll < 0.8) mode.resetSidePaneSession();
			else {
				activityMode = ["off", "on", "open"][Math.floor(random() * 3)]!;
				mode.settings.set("activityMap.mode", activityMode as "off" | "on" | "open");
				mode.applyActivityMapMode();
			}
			if (step % 25 === 0) await emit(start(`race${step}`, "bash", { command: "curl x" }));
			checkInvariants(activityMode);
		}
	});

	it("settings off while open closes the pane; IRC toggle mid-flight replaces activity; reset keeps activity open", async () => {
		await mode.init();
		const split = splitViews()[0]!;
		mode.toggleActivityMap();
		mode.toggleIrcSidebar();
		mode.toggleActivityMap();
		expect(split.pane).toBeInstanceOf(ActivityMapPane);
		mode.resetSidePaneSession();
		expect(split.pane).toBeInstanceOf(ActivityMapPane);
		mode.settings.set("activityMap.mode", "off");
		mode.applyActivityMapMode();
		expect(split.pane).toBeNull();
		mode.toggleActivityMap();
		expect(split.pane).toBeNull();
		mode.settings.set("activityMap.mode", "on");
		mode.applyActivityMapMode();
		expect(split.pane).toBeNull();
		mode.toggleIrcSidebar();
		mode.settings.set("activityMap.mode", "open");
		mode.applyActivityMapMode();
		expect(split.pane).toBeInstanceOf(ActivityMapPane);
		expect(mode.captureIrcArrivalSnapshot().panelVisible).toBe(false);
	});

	it("N ledger changes cause at most N wiring renders while open, none while closed or off", async () => {
		await mode.init();
		const requestRender = vi.spyOn(mode.ui, "requestRender").mockImplementation(() => {});
		const N = 50;
		async function burst(prefix: string): Promise<number> {
			requestRender.mockClear();
			for (let i = 0; i < N; i++) {
				// Pending id: the start handler itself requests nothing, only the wiring rule may.
				mode.pendingTools.set(`${prefix}${i}`, {} as never);
				await emit(start(`${prefix}${i}`, "bash", { command: "bun test" }));
			}
			return requestRender.mock.calls.length;
		}

		mode.settings.set("activityMap.mode", "off");
		mode.applyActivityMapMode();
		const offCalls = await burst("off");

		mode.settings.set("activityMap.mode", "on");
		mode.applyActivityMapMode();
		const closedCalls = await burst("closed");
		expect(closedCalls).toBe(offCalls);

		mode.toggleActivityMap();
		expect(mode.isActivityMapEffective()).toBe(true);
		const openCalls = await burst("open");
		expect(openCalls - offCalls).toBeLessThanOrEqual(N);
		expect(openCalls - offCalls).toBeGreaterThan(0);

		// Replaying the same ids changes no epoch: the wiring requests nothing extra.
		const epoch = mode.activityLedger?.mutationEpoch;
		const replayCalls = await burst("open");
		expect(mode.activityLedger?.mutationEpoch).toBe(epoch);
		expect(replayCalls).toBe(offCalls);

		// IRC pane instead of the map: no wiring renders.
		mode.toggleIrcSidebar();
		expect(mode.isActivityMapEffective()).toBe(false);
		const ircCalls = await burst("irc");
		expect(ircCalls).toBe(offCalls);

		// Narrow terminal while requested open: not effective, no wiring renders.
		mode.toggleActivityMap();
		forceTerminalSize(mode, 64, 24);
		expect(mode.isActivityMapEffective()).toBe(false);
		const narrowCalls = await burst("narrow");
		expect(narrowCalls).toBe(offCalls);
	});

	// Tenth-pass hold guard: the one-time ledger adapter warning resets per session, per adapter.
	it("adapter failures warn once per adapter per session across repeated session resets", async () => {
		let hooks: AntigravityRuntimeHooks | undefined;
		vi.spyOn(getAntigravityAcpRuntime(), "setUiHooks").mockImplementation(next => {
			hooks = next;
		});
		await mode.init();
		const onToolActivity = hooks?.onToolActivity;
		if (!onToolActivity) throw new Error("Antigravity hooks were not installed");
		const ledger = mode.activityLedger;
		if (!ledger) throw new Error("ledger missing");
		vi.spyOn(ledger, "applySessionEvent").mockImplementation(() => {
			throw new Error("session boom");
		});
		vi.spyOn(ledger, "applyAntigravityActivity").mockImplementation(() => {
			throw new Error("antigravity boom");
		});
		const warn = vi.spyOn(logger, "warn");
		const count = (needle: string): number =>
			warn.mock.calls.filter(([message]) => String(message).includes(needle)).length;

		for (let sessionIndex = 1; sessionIndex <= 3; sessionIndex++) {
			for (let i = 0; i < 3; i++) {
				await emit(start(`s${sessionIndex}-${i}`, "bash", { command: "curl x" }));
				onToolActivity({ toolCallId: `skc-acp-s${sessionIndex}-${i}`, title: "SKC:execute", status: "failed" });
			}
			expect(mode.pendingTools.has(`s${sessionIndex}-2`)).toBe(true);
			expect(count("session event")).toBe(sessionIndex);
			expect(count("Antigravity activity")).toBe(sessionIndex);
			mode.resetSidePaneSession();
		}

		// The flags are independent: only Antigravity fails in session 4.
		for (let i = 0; i < 3; i++)
			onToolActivity({ toolCallId: `skc-acp-s4-${i}`, title: "SKC:execute", status: "failed" });
		expect(count("Antigravity activity")).toBe(4);
		expect(count("session event")).toBe(3);
		await emit(start("s4-x", "bash", { command: "ls" }));
		expect(count("session event")).toBe(4);
	});
});

// Tenth-pass hold guard: `◆ Model · old → new` keeps the new ID, shortens the old ID only into >= 6 cells,
// never shrinks `◆ Model`, never shows the provider, and never exceeds the width.
describe("red-team AC9: model-change row at every width", () => {
	it("holds its truncation contract for long, short, CJK, equal, and empty previous IDs", () => {
		const base = new ActivityLedger().snapshot();
		const prevs = [
			`prov${CANARY}/claude-sonnet-4-5-20250929-extended-thinking`,
			`prov${CANARY}/o1`,
			`prov${CANARY}/模型七十二号超长版本标识符`,
			`prov${CANARY}/claude-opus-4-6`,
			"",
			`prov${CANARY}/`,
		];
		const nexts = [
			`prov${CANARY}/claude-opus-4-6`,
			"x",
			`prov${CANARY}/新模型名称`,
			`a/b${CANARY}/llama-3.1-405b-instruct`,
		];
		for (const ascii of [false, true]) {
			const theme: ActivityMapTheme = { ...plainTheme, getSymbolPreset: () => (ascii ? "ascii" : "unicode") };
			const prefix = ascii ? "# Model" : "◆ Model";
			const arrow = ascii ? "->" : "→";
			for (const previousName of prevs) {
				for (const name of nexts) {
					const row: FeedRow = {
						kind: "model-change",
						station: "model",
						name: name as ActivityName,
						previousName: previousName as ActivityName,
						folded: 0,
					};
					const newId = name.slice(name.lastIndexOf("/") + 1);
					const oldId = previousName.slice(previousName.lastIndexOf("/") + 1);
					for (let width = 10; width <= 80; width++) {
						const lines = renderActivityPane({ ...base, feed: [row] }, width, "rows", theme, { rowBudget: 5 });
						const line = lines.find(l => l.startsWith(prefix));
						if (line === undefined) throw new Error(`no model-change row at width ${width}`);
						expect(visibleWidth(line)).toBeLessThanOrEqual(width);
						expect(line).not.toContain(CANARY);
						const body = line.slice(prefix.length + 3);
						const at = body.indexOf(` ${arrow} `);
						if (body.startsWith(`${arrow} `)) {
							// `→ new` only: allowed only when fewer than 6 cells would remain for the old ID.
							const oldRoom = width - prefix.length - 3 - (arrow.length + 2) - visibleWidth(newId);
							if (oldId.length > 0) expect(oldRoom).toBeLessThan(6);
						} else if (at !== -1) {
							// `old → new`: the new ID is complete; a shortened old ID keeps >= 5 cells + ellipsis
							// (6 cells of room; a wide character that does not fit leaves 5).
							expect(body.endsWith(` ${arrow} ${newId}`)).toBe(true);
							const shownOld = body.slice(0, at);
							expect(oldId.length).toBeGreaterThan(0);
							if (shownOld !== oldId) {
								expect(visibleWidth(shownOld)).toBeGreaterThanOrEqual(5);
								expect(shownOld.endsWith(ascii ? "..." : "…")).toBe(true);
							}
						} else {
							expect(line).toBe(prefix);
						}
					}
				}
			}
		}
	});
});
