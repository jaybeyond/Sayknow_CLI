import { expect, test } from "bun:test";
import type { ObservableSession } from "../src/modes/session-observer-registry";
import { TmuxSubagentObserver } from "../src/modes/tmux-subagent-observer";

test("observes the selected execution without following a replacement or stopping the child", async () => {
	let selected: ObservableSession = {
		id: "worker",
		kind: "subagent",
		label: "한글\u001b[31m 점검",
		status: "active",
		lastUpdate: 0,
		executionIdentity: { ownerId: "parent", subagentId: "worker", executionId: "run-1" },
	};
	const calls: string[][] = [];
	const observer = new TmuxSubagentObserver(
		() => selected,
		{ TMUX_PANE: "%8" },
		(_command, args) => {
			calls.push(args);
			return { exitCode: 0, stdout: Buffer.from("%9\n") };
		},
	);
	try {
		expect(observer.open()).toEqual({ ok: true });
		const args = calls[0]!;
		expect(args.slice(0, 2)).toEqual(["split-window", "-d"]);
		expect(args.slice(-5, -1)).toEqual(["-t", "%8", "/usr/bin/tail", "-F"]);
		const snapshot = Bun.file(args.at(-1)!);
		const text = await snapshot.text();
		expect(text).toContain("한글 점검");
		expect(text).not.toContain("\u001b");
		selected = { ...selected, executionIdentity: { ownerId: "parent", subagentId: "worker", executionId: "run-2" } };
		observer.sync();
		expect(calls.slice(1)).toEqual([["kill-pane", "-t", "%9"]]);
		expect(await snapshot.exists()).toBe(false);
	} finally {
		observer.close();
	}
});

test("fails closed outside tmux and for unmanaged executions", () => {
	const session: ObservableSession = {
		id: "worker",
		kind: "subagent",
		label: "worker",
		status: "active",
		lastUpdate: 0,
	};
	const spawn = () => {
		throw new Error("An unavailable observer must not spawn a pane");
	};
	expect(new TmuxSubagentObserver(() => session, { TMUX_PANE: "not-a-pane" }, spawn).open()).toEqual({
		ok: false,
		reason: "not_in_tmux",
	});
	expect(new TmuxSubagentObserver(() => session, { TMUX_PANE: "%8" }, spawn).open()).toEqual({
		ok: false,
		reason: "identity_unavailable",
	});
});
