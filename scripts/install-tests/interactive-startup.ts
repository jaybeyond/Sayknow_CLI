const [skc, ...args] = process.argv.slice(2);
const useTmux = args.includes("--tmux");
const ready = Promise.withResolvers<void>();
const decoder = new TextDecoder();
let output = "";
const child = Bun.spawn([skc, ...args], {
	terminal: {
		cols: 120,
		rows: 40,
		data(_terminal, data) {
			output += decoder.decode(data, { stream: true });
			if (output.includes("package install")) ready.resolve();
		},
	},
});

const timeout = setTimeout(() => ready.reject(new Error("Timed out waiting for the welcome screen")), 30_000);
try {
	await Promise.race([
		ready.promise,
		child.exited.then(code => {
			throw new Error(`SKC exited before the welcome screen (status ${code})`);
		}),
	]);
	if (useTmux) {
		const tmux = Bun.spawnSync(["tmux", "list-clients"]);
		if (tmux.exitCode !== 0 || tmux.stdout.length === 0) throw new Error("SKC did not attach a tmux client");
	}
	process.stdout.write(`${[skc, ...args].join(" ")} reached the welcome screen\n`);
} catch (error) {
	if (useTmux) {
		const pane = Bun.spawnSync(["tmux", "capture-pane", "-p", "-S", "-"]);
		if (pane.exitCode === 0) output += `\nTmux pane:\n${pane.stdout.toString()}`;
	}
	throw new Error(`${[skc, ...args].join(" ")} failed to start\n${output}`, { cause: error });
} finally {
	clearTimeout(timeout);
	child.kill("SIGKILL");
	child.terminal?.close();
	await child.exited;
}
