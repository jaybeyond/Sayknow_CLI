import { afterEach, describe, expect, it } from "bun:test";
import { detectSystemLanguage, getLanguage, resolveLanguage, SUPPORTED_LANGUAGES, setLanguage, t } from "../src/i18n";

afterEach(() => setLanguage("en"));

describe("i18n engine", () => {
	it("supports en/ko/zh/ja/es/fr/de", () => {
		expect([...SUPPORTED_LANGUAGES]).toEqual(["en", "ko", "zh", "ja", "es", "fr", "de"]);
	});

	it("translates a key per active language", () => {
		setLanguage("en");
		expect(t("welcome.sessions")).toBe("sessions");
		setLanguage("ko");
		expect(t("welcome.sessions")).toBe("세션");
		setLanguage("zh");
		expect(t("welcome.sessions")).toBe("会话");
		setLanguage("ja");
		expect(t("welcome.sessions")).toBe("セッション");
	});

	it("falls back to English when a key is missing in the active language", () => {
		// lang.en is only defined in the English catalog; ko has no override.
		setLanguage("ko");
		expect(t("lang.en")).toBe("English");
	});

	it("interpolates parameters", () => {
		setLanguage("en");
		expect(t("welcome.allSessions", { key: "Alt+R" })).toBe("Alt+R all sessions");
		// Unknown placeholders are left in place rather than dropped.
		expect(t("welcome.allSessions")).toBe("{key} all sessions");
	});

	it("detects an explicit non-English LANG locale", () => {
		// Explicit non-English env locales win over platform defaults, so these are
		// deterministic regardless of the machine's system locale.
		const orig = process.env.LANG;
		try {
			process.env.LANG = "ko_KR.UTF-8";
			expect(detectSystemLanguage()).toBe("ko");
			process.env.LANG = "zh_CN.UTF-8";
			expect(detectSystemLanguage()).toBe("zh");
			process.env.LANG = "ja_JP.UTF-8";
			expect(detectSystemLanguage()).toBe("ja");
		} finally {
			if (orig === undefined) delete process.env.LANG;
			else process.env.LANG = orig;
		}
	});

	it("resolves 'auto' to a concrete language and applies it", () => {
		const orig = process.env.LANG;
		try {
			process.env.LANG = "ja_JP.UTF-8";
			expect(resolveLanguage("auto")).toBe("ja");
			setLanguage("auto");
			expect(getLanguage()).toBe("ja");
		} finally {
			if (orig === undefined) delete process.env.LANG;
			else process.env.LANG = orig;
		}
	});

	it("localizes compaction and branch summary labels and headers", () => {
		setLanguage("ko");
		expect(t("compaction.label")).toBe("[작업 요약]");
		expect(t("compaction.collapsed", { tokens: "12,345" })).toBe("12,345 토큰에서 요약됨 (ctrl+o로 펼치기)");
		expect(t("branchSummary.label")).toBe("[브랜치 요약]");

		setLanguage("en");
		expect(t("compaction.label")).toBe("[compaction]");
		expect(t("compaction.collapsed", { tokens: "12,345" })).toBe("Compacted from 12,345 tokens (ctrl+o to expand)");
	});
});
