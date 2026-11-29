import { Args, Command, Flags } from "@sayknow-cli/utils/cli";
import { renderCliWriteReceipt } from "../skc-runtime/cli-write-receipt";
import {
	buildOctoHudSummary,
	executeSkcOctoApiOperation,
	listSkcOctos,
	monitorSkcOctoSnapshot,
	parseOctoLaunchArgs,
	persistSkcOctoModeStateSummary,
	readSkcOctoEvents,
	readSkcOctoSnapshot,
	type SkcOctoSnapshot,
	shutdownSkcOcto,
	startSkcOcto,
} from "../skc-runtime/octo-runtime";
import { renderOctoStatusMarkdown } from "../skc-runtime/state-renderer";
import { syncSkillActiveState } from "../skill-state/active-state";

function writeJson(value: unknown): void {
	process.stdout.write(`${JSON.stringify(value, null, 2)}\n`);
}

function writeText(lines: string[]): void {
	process.stdout.write(`${lines.join("\n")}\n`);
}
async function syncOctoHud(snapshot: SkcOctoSnapshot): Promise<void> {
	try {
		const events = await readSkcOctoEvents(snapshot.octo_name);
		await syncSkillActiveState({
			cwd: process.cwd(),
			skill: "octo",
			active: snapshot.phase !== "complete" && snapshot.phase !== "cancelled",
			phase: snapshot.phase,
			hud: await buildOctoHudSummary(snapshot, events.at(-1)),
			source: "skc-octo",
		});
		await persistSkcOctoModeStateSummary(snapshot, process.cwd());
	} catch {
		// HUD sync is best-effort and must not change command semantics.
	}
}

function formatTaskCounts(counts: Record<string, number>): string {
	return Object.entries(counts)
		.map(([status, count]) => `${status}=${count}`)
		.join(" ");
}

function snapshotWriteReceipt(snapshot: SkcOctoSnapshot): Record<string, unknown> {
	return {
		ok: true,
		octo_name: snapshot.octo_name,
		phase: snapshot.phase,
		state_dir: snapshot.state_dir,
		tmux_session: snapshot.tmux_session,
		tmux_target: snapshot.tmux_target,
		worker_count: snapshot.workers.length,
		task_counts: snapshot.task_counts,
	};
}

function writeReceipt(value: Record<string, unknown>): void {
	process.stdout.write(renderCliWriteReceipt(value));
}

function parseInputFlag(argv: string[]): Record<string, unknown> {
	const index = argv.indexOf("--input");
	if (index < 0) return {};
	const raw = argv[index + 1];
	if (!raw) throw new Error("missing_api_input");
	const parsed = JSON.parse(raw) as unknown;
	if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("invalid_api_input");
	return parsed as Record<string, unknown>;
}

export default class Octo extends Command {
	static description =
		"Run Octo, SKC's tmux-backed parallel-worker workflow, from an existing tmux/SKC --tmux session; --dry-run writes ephemeral .skc/_session-{sessionid}/state/octo state only";
	static strict = false;

	static args = {
		action: Args.string({
			description: "start (default), status, monitor, list, shutdown, resume, or api",
			required: false,
		}),
	};

	static flags = {
		json: Flags.boolean({ char: "j", description: "Emit machine-readable JSON", default: false }),
		"dry-run": Flags.boolean({
			description:
				"Create ephemeral .skc/_session-{sessionid}/state/octo state without starting tmux panes; do not commit generated state",
			default: false,
		}),
	};

	static examples = [
		"skc --tmux  # start the required tmux-backed leader session first",
		'skc octo 3:executor "Implement the approved plan"',
		"skc octo status <octo-name> --json",
		"skc octo monitor <octo-name> --json",
		'skc octo api claim-task --input \'{"octo_name":"demo","worker_id":"worker-1"}\' --json',
		'skc octo 2:executor --dry-run --json "Preview state only"',
		"skc octo shutdown <octo-name>",
	];

	async run(): Promise<void> {
		const { flags } = await this.parse(Octo);
		const [action = "start", ...rest] = this.argv;
		const json = flags.json ?? this.argv.includes("--json");
		const dryRun = flags["dry-run"] ?? this.argv.includes("--dry-run");

		if (action === "list") {
			const octos = await listSkcOctos();
			if (json) {
				writeJson({ octos });
				return;
			}
			writeText(octos.map(octo => `${octo.octo_name}\t${octo.phase}\t${octo.task_total} task(s)`));
			return;
		}

		if (action === "status") {
			const octoName = rest.find(arg => !arg.startsWith("--"));
			if (!octoName) throw new Error("missing_octo_name");
			const snapshot = await readSkcOctoSnapshot(octoName);
			if (json) {
				writeJson(snapshot);
				return;
			}
			writeText([
				renderOctoStatusMarkdown(snapshot).trimEnd(),
				"- mode: read-only status; use `skc octo monitor <octo-name>` or `skc octo resume <octo-name>` for recovery/integration",
			]);
			void formatTaskCounts(snapshot.task_counts);
			return;
		}

		if (action === "monitor" || action === "resume") {
			const octoName = rest.find(arg => !arg.startsWith("--"));
			if (!octoName) throw new Error("missing_octo_name");
			const snapshot = await monitorSkcOctoSnapshot(octoName);
			await syncOctoHud(snapshot);
			if (json) {
				writeReceipt(snapshotWriteReceipt(snapshot));
				return;
			}
			writeText([
				renderOctoStatusMarkdown(snapshot).trimEnd(),
				"- mode: mutating monitor; liveness recovery and integration may have run",
			]);
			void formatTaskCounts(snapshot.task_counts);
			return;
		}

		if (action === "shutdown") {
			const octoName = rest.find(arg => !arg.startsWith("--"));
			if (!octoName) throw new Error("missing_octo_name");
			const snapshot = await shutdownSkcOcto(octoName);
			await syncOctoHud(snapshot);
			if (json) {
				writeReceipt(snapshotWriteReceipt(snapshot));
				return;
			}
			writeText([`octo: ${snapshot.octo_name}`, `phase: ${snapshot.phase}`, `state: ${snapshot.state_dir}`]);
			return;
		}

		if (action === "api") {
			const [operation] = rest;
			if (!operation || operation === "--help" || operation === "help") {
				writeText([
					"Supported operations:",
					"send-message broadcast mailbox-list mailbox-mark-delivered mailbox-mark-notified notification-list notification-read notification-replay notification-mark-pane-attempt worker-startup-ack",
					"create-task read-task list-tasks update-task claim-task transition-task-status release-task-claim",
					"read-config read-manifest read-worker-status update-worker-status read-worker-heartbeat recover-stale-claims update-worker-heartbeat read-worker-memory-guard update-worker-memory-guard apply-worker-memory-guard write-worker-inbox write-worker-identity",
					"append-event read-events read-traces await-event write-shutdown-request read-shutdown-ack read-monitor-snapshot write-monitor-snapshot read-task-approval write-task-approval",
					"Completion example:",
					'transition-task-status --input \'{"octo_name":"demo","task_id":"task-1","to":"completed","claim_token":"...","completion_evidence":{"summary":"done","items":[{"kind":"command","status":"passed","summary":"focused tests passed","command":"bun test packages/coding-agent/test/skc-runtime/octo-runtime.test.ts"}]}}\' --json',
					'Review-only completion may use {"kind":"inspection","status":"verified","summary":"review passed","location":"agent://review"}.',
					'Typed lane task example: create-task --input \'{"octo_name":"demo","subject":"Verify delivery","description":"Run verification","owner":"worker-1","lane":"verification","required_role":"executor","depends_on":["task-1"]}\' --json',
				]);
				return;
			}
			const input = parseInputFlag(rest);
			const result = await executeSkcOctoApiOperation(operation, input);
			const octoName = String(input.octo_name ?? "").trim();
			if (octoName) {
				try {
					await syncOctoHud(await readSkcOctoSnapshot(octoName));
				} catch {
					// API operations without a resolvable snapshot leave HUD state unchanged.
				}
			}
			writeReceipt(result as Record<string, unknown>);
			return;
		}

		const startArgs = action === "start" ? rest : this.argv;
		const options = parseOctoLaunchArgs(startArgs);
		const snapshot = await startSkcOcto({ ...options, dryRun });
		await syncOctoHud(snapshot);
		if (json) {
			writeReceipt(snapshotWriteReceipt(snapshot));
			return;
		}
		writeText([
			`octo: ${snapshot.octo_name}`,
			`phase: ${snapshot.phase}`,
			`tmux: ${snapshot.tmux_session}`,
			`state: ${snapshot.state_dir}`,
			`workers: ${snapshot.workers.length}`,
			...(dryRun
				? [
						"dry-run: wrote ephemeral .skc/_session-{sessionid}/state/octo state only; do not commit generated .skc state",
					]
				: []),
		]);
	}
}
