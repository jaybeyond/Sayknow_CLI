/** Settings renamed without a schema version bump: files already at the current version still use the old names. */
const RENAMED_SETTINGS: Record<string, string> = {
	"goal.continuationModes": "mission.continuationModes",
	"goal.enabled": "mission.enabled",
	"goal.statusInFooter": "mission.statusInFooter",
	"hindsight.apiToken": "recall.apiToken",
	"hindsight.apiUrl": "recall.apiUrl",
	"hindsight.autoRecall": "recall.auto",
	"hindsight.autoRetain": "recall.autoRetain",
	"hindsight.bankId": "recall.bankId",
	"hindsight.bankIdPrefix": "recall.bankIdPrefix",
	"hindsight.bankMission": "recall.bankMission",
	"hindsight.debug": "recall.debug",
	"hindsight.mentalModelAutoSeed": "recall.mentalModelAutoSeed",
	"hindsight.mentalModelMaxRenderChars": "recall.mentalModelMaxRenderChars",
	"hindsight.mentalModelRefreshIntervalMs": "recall.mentalModelRefreshIntervalMs",
	"hindsight.mentalModelsEnabled": "recall.mentalModelsEnabled",
	"hindsight.recallBudget": "recall.budget",
	"hindsight.recallContextTurns": "recall.contextTurns",
	"hindsight.recallMaxQueryChars": "recall.maxQueryChars",
	"hindsight.recallMaxTokens": "recall.maxTokens",
	"hindsight.recallTypes": "recall.types",
	"hindsight.retainContext": "recall.retainContext",
	"hindsight.retainEveryNTurns": "recall.retainEveryNTurns",
	"hindsight.retainMission": "recall.retainMission",
	"hindsight.retainMode": "recall.retainMode",
	"hindsight.retainOverlapTurns": "recall.retainOverlapTurns",
	"hindsight.scoping": "recall.scoping",
	"notifications.telegram.btw.enabled": "notifications.telegram.aside.enabled",
	"skills.enablePiProject": "skills.enableSkcProject",
	"skills.enablePiUser": "skills.enableSkcUser",
	"ttsr.contextMode": "streamRules.contextMode",
	"ttsr.enabled": "streamRules.enabled",
	"ttsr.interruptMode": "streamRules.interruptMode",
	"ttsr.repeatGap": "streamRules.repeatGap",
	"ttsr.repeatMode": "streamRules.repeatMode",
};

type Raw = Record<string, unknown>;

function isRecord(value: unknown): value is Raw {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Moves values kept under an old name to the current one, in place. A value under the current name wins. */
export function applyRenamedSettings(raw: Raw): void {
	for (const [oldPath, newPath] of Object.entries(RENAMED_SETTINGS)) {
		const oldKeys = oldPath.split(".");
		const parents = [raw];
		for (const key of oldKeys.slice(0, -1)) {
			const next = parents[parents.length - 1][key];
			if (!isRecord(next)) break;
			parents.push(next);
		}
		if (parents.length !== oldKeys.length) continue;
		const oldKey = oldKeys[oldKeys.length - 1];
		const holder = parents[parents.length - 1];
		if (!(oldKey in holder)) continue;
		const value = holder[oldKey];
		delete holder[oldKey];
		for (let depth = parents.length - 1; depth > 0 && Object.keys(parents[depth]).length === 0; depth--)
			delete parents[depth - 1][oldKeys[depth - 1]];

		const newKeys = newPath.split(".");
		const newKey = newKeys[newKeys.length - 1];
		let target = raw;
		for (const key of newKeys.slice(0, -1)) {
			target[key] ??= {};
			target = target[key] as Raw;
			if (!isRecord(target)) break;
		}
		if (isRecord(target) && !(newKey in target)) target[newKey] = value;
	}
	if (isRecord(raw.memory) && raw.memory.backend === "hindsight") raw.memory.backend = "recall";
}
