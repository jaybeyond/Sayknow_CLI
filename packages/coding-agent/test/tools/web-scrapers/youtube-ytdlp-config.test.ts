import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import * as toolsManager from "../../../src/utils/tools-manager";
import { handleYouTube } from "../../../src/web/scrapers/youtube";

/**
 * Stands in for yt-dlp: logs each argv, then answers for a video that lists both
 * caption kinds but only delivers the automatic one, so all four runs happen.
 */
function fakeYtDlp(argvLog: string): string {
	return `#!/bin/sh
printf '%s\\n' "$*" >> '${argvLog}'
case "$*" in
  *--dump-json*) echo '{"title":"Fixture video","channel":"Fixture channel"}' ;;
  *--list-subs*) echo '[info] Available subtitles for x:'; echo '[info] Available automatic captions for x:' ;;
  *--write-auto-sub*)
    previous=""
    for arg in "$@"; do
      if [ "$previous" = "-o" ]; then
        printf 'WEBVTT\\n\\n00:00:00.000 --> 00:00:01.000\\nhello from captions\\n' > "$arg.en.vtt"
      fi
      previous="$arg"
    done ;;
esac
`;
}

describe.skipIf(process.platform === "win32")("handleYouTube yt-dlp configuration", () => {
	let root: string;
	let argvLog: string;

	beforeEach(async () => {
		root = await fs.mkdtemp(path.join(os.tmpdir(), "youtube-ytdlp-config-"));
		argvLog = path.join(root, "argv.log");
		const executable = path.join(root, "yt-dlp");
		await fs.writeFile(executable, fakeYtDlp(argvLog), { mode: 0o755 });
		vi.spyOn(toolsManager, "ensureTool").mockResolvedValue(executable);
	});

	afterEach(async () => {
		vi.restoreAllMocks();
		await fs.rm(root, { recursive: true, force: true });
	});

	it("tells yt-dlp to ignore config files in every run and still returns metadata and captions", async () => {
		const result = await handleYouTube("https://youtu.be/dQw4w9WgXcQ", 30);

		expect(result?.content).toContain("# Fixture video");
		expect(result?.content).toContain("**Channel:** Fixture channel");
		expect(result?.content).toContain("hello from captions");
		expect(result?.notes).toContain("Using auto-generated captions");

		const runs = (await fs.readFile(argvLog, "utf8")).trim().split("\n");
		expect(runs.map(run => /--(dump-json|list-subs|write-sub|write-auto-sub)/.exec(run)?.[1])).toEqual([
			"dump-json",
			"list-subs",
			"write-sub",
			"write-auto-sub",
		]);
		expect(runs.filter(run => !run.split(" ").includes("--ignore-config"))).toEqual([]);
	});
});
