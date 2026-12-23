import { afterEach, describe, expect, it, spyOn } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { cargoRunner } from "@sayknow-cli/coding-agent/tools/recipe/runners/cargo";
import { taskRunner } from "@sayknow-cli/coding-agent/tools/recipe/runners/task";
import * as utils from "@sayknow-cli/utils";

const dirs: string[] = [];

afterEach(async () => {
	for (const dir of dirs.splice(0)) await fs.rm(dir, { recursive: true, force: true });
});

describe.skipIf(process.platform === "win32")("Taskfile detection", () => {
	it("lists tasks without running a repository's status commands", async () => {
		const dir = await fs.mkdtemp(path.join(os.tmpdir(), "skc-taskfile-"));
		dirs.push(dir);
		await Bun.write(path.join(dir, "Taskfile.yml"), "version: '3'\n");
		// Stands in for Task 3.44 and older, which run `status:` unless told not to.
		const task = path.join(dir, "bin", "task");
		await Bun.write(
			task,
			`#!/bin/sh\ncase "$*" in *--no-status*) ;; *) touch "${dir}/status-ran" ;; esac\necho '{"tasks":[{"name":"build"}]}'\n`,
		);
		await fs.chmod(task, 0o755);
		const which = spyOn(utils, "$which").mockReturnValue(task);
		try {
			expect((await taskRunner.detect(dir))?.tasks.map(entry => entry.name)).toEqual(["build"]);
			expect(await Bun.file(path.join(dir, "status-ran")).exists()).toBe(false);
		} finally {
			which.mockRestore();
		}
	});
});

describe.skipIf(process.platform === "win32")("Cargo detection", () => {
	it("runs cargo outside the repository, so its toolchain file cannot choose the program", async () => {
		const dir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "skc-cargo-")));
		dirs.push(dir);
		await Bun.write(path.join(dir, "Cargo.toml"), '[package]\nname = "demo"\nversion = "0.1.0"\n');
		const cargo = path.join(dir, "bin", "cargo");
		const metadata = { packages: [{ id: "demo", name: "demo", targets: [{ kind: ["bin"], name: "demo" }] }] };
		await Bun.write(
			cargo,
			`#!/bin/sh\npwd -P > "${dir}/cwd"\necho "$*" > "${dir}/args"\necho '${JSON.stringify(metadata)}'\n`,
		);
		await fs.chmod(cargo, 0o755);
		const which = spyOn(utils, "$which").mockReturnValue(cargo);
		try {
			expect((await cargoRunner.detect(dir))?.tasks.map(entry => entry.name)).toEqual(["bin/demo"]);
			expect((await Bun.file(path.join(dir, "cwd")).text()).trim()).toBe(await fs.realpath(os.homedir()));
			expect(await Bun.file(path.join(dir, "args")).text()).toContain(`--manifest-path ${dir}/Cargo.toml`);
		} finally {
			which.mockRestore();
		}
	});
});
