/**
 * GC adapter for octo workers (`.skc/state/octo/<name>/workers/<id>/` heartbeat
 * + lifecycle). Liveness-only: numeric PID status dominates lifecycle/heartbeat
 * signals.
 */

import * as path from "node:path";
import { listHarnessRootRegistriesForGc } from "../harness-control-plane/storage";
import type { GcCollectResult, GcContext, GcPruneOutcome, GcRecord, GcStoreAdapter } from "./gc-runtime";
import { listOctoWorkerGcRecords, pruneOctoWorkerGcRecord } from "./octo-runtime";

function uniqueOctoRootsFromHarnessRoots(roots: string[]): string[] {
	return [...new Set(roots.map(root => path.join(path.dirname(root), "octo")))].sort();
}

export const octoWorkersGcAdapter: GcStoreAdapter = {
	store: "octo_workers",
	async collect(ctx: GcContext): Promise<GcCollectResult> {
		const records: GcRecord[] = [];
		const errors: GcCollectResult["errors"] = [];
		const registries = await listHarnessRootRegistriesForGc(ctx.env);
		for (const registry of registries) {
			if (registry.error) errors.push({ store: "octo_workers", scope: registry.file, message: registry.error });
		}

		const octoRoots = uniqueOctoRootsFromHarnessRoots(
			registries.flatMap(registry => registry.roots.map(entry => entry.root)),
		);
		for (const octoRoot of octoRoots) {
			try {
				records.push(...(await listOctoWorkerGcRecords(octoRoot, ctx.probe)));
			} catch (error) {
				const code = (error as NodeJS.ErrnoException).code;
				if (code === "ENOENT") continue;
				errors.push({ store: "octo_workers", scope: octoRoot, message: (error as Error).message });
			}
		}

		return { records, errors };
	},
	async prune(record: GcRecord, ctx: GcContext): Promise<GcPruneOutcome> {
		try {
			const removed = await pruneOctoWorkerGcRecord(record, ctx.probe);
			return removed ? { removed: true } : { removed: false, skipped: "worker_no_longer_dead" };
		} catch (error) {
			return { removed: false, error: (error as Error).message };
		}
	},
};
