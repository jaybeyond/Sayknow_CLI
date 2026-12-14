import { afterEach, describe, expect, it } from "bun:test";
import * as os from "node:os";
import * as path from "node:path";
import { getPackageDir } from "@sayknow-cli/coding-agent/config";

const ORIGINAL_SKC_PACKAGE_DIR = process.env.SKC_PACKAGE_DIR;

describe("getPackageDir", () => {
	afterEach(() => {
		if (ORIGINAL_SKC_PACKAGE_DIR === undefined) delete process.env.SKC_PACKAGE_DIR;
		else process.env.SKC_PACKAGE_DIR = ORIGINAL_SKC_PACKAGE_DIR;
	});

	it("returns SKC_PACKAGE_DIR when configured", () => {
		const skcPackageDir = path.join(os.tmpdir(), "skc-package-dir");

		process.env.SKC_PACKAGE_DIR = skcPackageDir;

		expect(getPackageDir()).toBe(skcPackageDir);
	});
});
