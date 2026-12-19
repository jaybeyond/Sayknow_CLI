/**
 * Shared QuickJS (WASM) sandbox for Sayknow-CLI Code Mode MCP (`search` and `execute`).
 *
 * Enforces the Code Mode MCP security & resource contract:
 * - Fixed 2-tool MCP surface (`search` + `execute`) regardless of backend tool count.
 * - `search`: read-only QuickJS script against a deeply frozen `catalog` snapshot.
 * - `execute`: isolated QuickJS WASM sandbox with JSON-only host bridge (`skc` / `env`),
 *   recursive prototype-pollution stripping (`__proto__`, `constructor`, `prototype`),
 *   per-execute tool call rate cap, and `sleep`.
 * - Hard caps: 128 MiB guest heap, 256 KiB stack, wall-clock deadline (interrupt handler + timer),
 *   AbortSignal propagation, unsettled promise deadlock detection, and 100k char output cap.
 */
import RELEASE_SYNC from "@jitl/quickjs-wasmfile-release-sync";
import quickjsWasmPath from "@jitl/quickjs-wasmfile-release-sync/wasm" with { type: "file" };
import {
	newQuickJSWASMModuleFromVariant,
	newVariant,
	type QuickJSContext,
	type QuickJSDeferredPromise,
	type QuickJSHandle,
	type QuickJSRuntime,
	type QuickJSWASMModule,
	type VmCallResult,
} from "quickjs-emscripten-core";
import { wrapCode } from "../eval/js/shared/rewrite-imports";
import CODE_MODE_PRELUDE_SOURCE from "./prelude.txt" with { type: "text" };

export const CODE_MODE_MEMORY_LIMIT_BYTES = 128 * 1024 * 1024;
/** macOS worker/secondary threads default to 512 KiB; 256 KiB guarantees QuickJS raises a catchable stack overflow first. */
const CODE_MODE_MAX_STACK_BYTES = 256 * 1024;
export const CODE_MODE_DEFAULT_SEARCH_TIMEOUT_MS = 5_000;
export const CODE_MODE_DEFAULT_EXECUTE_TIMEOUT_MS = 120_000;
export const CODE_MODE_MIN_TIMEOUT_MS = 1_000;
export const CODE_MODE_MAX_TIMEOUT_MS = 600_000;
export const CODE_MODE_MAX_OUTPUT_CHARS = 100_000;
export const CODE_MODE_DEFAULT_MAX_TOOL_CALLS = 50;
const CODE_MODE_FINAL_TOKEN = 1;
const FORBIDDEN_OBJECT_KEYS = new Set(["__proto__", "constructor", "prototype"]);

export interface CodeModeToolCatalogEntry {
	readonly name: string;
	readonly exposedName: string;
	readonly description: string;
	readonly inputSchema: Record<string, unknown>;
	readonly tags?: readonly string[];
}

export interface CodeModeCatalogSnapshot {
	readonly tools: readonly CodeModeToolCatalogEntry[];
	readonly internalUrlSchemes: readonly string[];
	readonly hasInternalUrls: boolean;
	readonly resourceSchemes?: readonly string[];
	readonly hasResources?: boolean;
}

export interface CodeModeSandboxResult {
	readonly text: string;
	readonly logs: readonly string[];
	readonly isError: boolean;
}

export interface CodeModeExecuteBridge {
	callTool(name: string, args: Record<string, unknown>, signal: AbortSignal): Promise<unknown>;
	readInternalUrl?(url: string, signal: AbortSignal): Promise<unknown>;
	listTools(): readonly CodeModeToolCatalogEntry[] | Promise<readonly CodeModeToolCatalogEntry[]>;
}

export interface CodeModeSearchOptions {
	readonly code: string;
	readonly catalog: CodeModeCatalogSnapshot;
	readonly timeoutMs?: number;
	readonly signal?: AbortSignal;
}

export interface CodeModeExecuteOptions {
	readonly code: string;
	readonly bridge: CodeModeExecuteBridge;
	readonly globalName?: string;
	readonly maxToolCalls?: number;
	readonly timeoutMs?: number;
	readonly signal?: AbortSignal;
}

let quickJsModulePromise: Promise<QuickJSWASMModule> | undefined;

export function loadCodeModeQuickJsModule(): Promise<QuickJSWASMModule> {
	quickJsModulePromise ??= newQuickJSWASMModuleFromVariant(
		newVariant(RELEASE_SYNC, { wasmBinary: async () => await Bun.file(quickjsWasmPath).arrayBuffer() }),
	).catch((error: unknown) => {
		quickJsModulePromise = undefined;
		throw error;
	});
	return quickJsModulePromise;
}

export function clampCodeModeTimeoutMs(raw: unknown, fallback: number): number {
	if (typeof raw !== "number" || !Number.isFinite(raw)) return fallback;
	return Math.max(CODE_MODE_MIN_TIMEOUT_MS, Math.min(CODE_MODE_MAX_TIMEOUT_MS, Math.floor(raw)));
}

function truncateCodeModeText(text: string): string {
	if (text.length <= CODE_MODE_MAX_OUTPUT_CHARS) return text;
	const kept = text.slice(0, CODE_MODE_MAX_OUTPUT_CHARS);
	return `${kept}\n... [truncated ${text.length - CODE_MODE_MAX_OUTPUT_CHARS} chars]`;
}

function safeJsonEncode(value: unknown): string {
	try {
		const encoded = JSON.stringify(value, (_key, item: unknown) => (typeof item === "bigint" ? `${item}` : item));
		return encoded ?? "null";
	} catch {
		return JSON.stringify(String(value));
	}
}

function formatGuestError(context: QuickJSContext, errHandle: QuickJSHandle): string {
	try {
		const dumped = context.dump(errHandle);
		if (dumped && typeof dumped === "object") {
			const record = dumped as { name?: unknown; message?: unknown; stack?: unknown };
			const name = typeof record.name === "string" && record.name.length > 0 ? record.name : "Error";
			const message = typeof record.message === "string" ? record.message : "";
			if (name === "InternalError" && message === "interrupted") {
				return "Code Mode execution interrupted (timeout or cancelled)";
			}
			const header = message ? `${name}: ${message}` : name;
			if (typeof record.stack === "string" && record.stack.trim().length > 0) {
				const stack = record.stack.trim();
				return stack.includes(header) ? stack : `${header}\n${stack}`;
			}
			return header;
		}
		return typeof dumped === "string" ? dumped : safeJsonEncode(dumped);
	} catch {
		return "Code Mode guest error";
	}
}

function isInterruptedGuestError(context: QuickJSContext, errHandle: QuickJSHandle): boolean {
	try {
		const dumped = context.dump(errHandle);
		if (!dumped || typeof dumped !== "object") return false;
		const record = dumped as { name?: unknown; message?: unknown };
		return record.name === "InternalError" && record.message === "interrupted";
	} catch {
		return false;
	}
}

function isPlainJsonObject(value: unknown): value is Record<string, unknown> {
	return value !== null && typeof value === "object" && !Array.isArray(value);
}

/**
 * Recursively rebuild parsed JSON values while stripping `__proto__`, `constructor`, and `prototype`
 * keys so untrusted guest payloads can never cause prototype pollution in the host runtime.
 */
export function sanitizeGuestJsonValue(value: unknown): unknown {
	if (Array.isArray(value)) {
		return value.map(item => sanitizeGuestJsonValue(item));
	}
	if (!isPlainJsonObject(value)) {
		return value;
	}
	const out: Record<string, unknown> = {};
	for (const [key, nested] of Object.entries(value)) {
		if (FORBIDDEN_OBJECT_KEYS.has(key)) continue;
		Object.defineProperty(out, key, {
			value: sanitizeGuestJsonValue(nested),
			writable: true,
			enumerable: true,
			configurable: true,
		});
	}
	return out;
}

/**
 * Parse a JSON object from untrusted guest JSON text without letting `__proto__` mutate prototypes.
 */
export function parseGuestArgsObject(rawJson: string): Record<string, unknown> {
	const parsed: unknown = JSON.parse(rawJson);
	if (parsed === null || parsed === undefined) return {};
	if (!isPlainJsonObject(parsed)) {
		throw new Error("Tool arguments must be a JSON object");
	}
	return sanitizeGuestJsonValue(parsed) as Record<string, unknown>;
}

function formatPresentedOutput(presentedJson: string, logs: readonly string[]): string {
	let body = "";
	try {
		const parsed = JSON.parse(presentedJson) as { kind?: string; text?: string; json?: string };
		if (parsed.kind === "text" && typeof parsed.text === "string") {
			body = parsed.text;
		} else if (parsed.kind === "json" && typeof parsed.json === "string") {
			body = parsed.json;
		}
	} catch {
		body = presentedJson;
	}
	const parts: string[] = [];
	if (logs.length > 0) {
		parts.push(logs.join("\n"));
	}
	if (body.length > 0) {
		parts.push(body);
	}
	if (parts.length === 0) {
		return "(completed with no output)";
	}
	return truncateCodeModeText(parts.join("\n\n"));
}

async function runInQuickJsSandbox(options: {
	mode: "search" | "execute";
	code: string;
	catalog?: CodeModeCatalogSnapshot;
	bridge?: CodeModeExecuteBridge;
	globalName?: string;
	maxToolCalls?: number;
	timeoutMs: number;
	signal?: AbortSignal;
}): Promise<CodeModeSandboxResult> {
	const logs: string[] = [];
	if (options.signal?.aborted) {
		return { text: "Code Mode execution cancelled.", logs, isError: true };
	}

	const mod = await loadCodeModeQuickJsModule();
	const runtime: QuickJSRuntime = mod.newRuntime();
	runtime.setMemoryLimit(CODE_MODE_MEMORY_LIMIT_BYTES);
	runtime.setMaxStackSize(CODE_MODE_MAX_STACK_BYTES);

	const abortController = new AbortController();
	const deadline = Date.now() + options.timeoutMs;
	let interrupted = false;
	let timedOut = false;
	let wake: PromiseWithResolvers<void> | undefined;

	const triggerWake = (): void => {
		if (!wake) return;
		const current = wake;
		wake = undefined;
		current.resolve();
	};

	const onExternalAbort = (): void => {
		interrupted = true;
		abortController.abort(options.signal?.reason ?? new Error("Aborted"));
		triggerWake();
	};
	options.signal?.addEventListener("abort", onExternalAbort, { once: true });

	const timeoutTimer = setTimeout(() => {
		timedOut = true;
		interrupted = true;
		abortController.abort(new Error(`Code Mode ${options.mode} exceeded ${options.timeoutMs}ms timeout`));
		triggerWake();
	}, options.timeoutMs);

	runtime.setInterruptHandler(() => {
		if (interrupted || abortController.signal.aborted) {
			interrupted = true;
			return true;
		}
		if (Date.now() >= deadline) {
			timedOut = true;
			interrupted = true;
			abortController.abort(new Error(`Code Mode ${options.mode} exceeded ${options.timeoutMs}ms timeout`));
			return true;
		}
		return false;
	});

	const context: QuickJSContext = runtime.newContext();
	const pendingDeferreds = new Set<QuickJSDeferredPromise>();
	const sleepTimers = new Set<NodeJS.Timeout>();
	let disposed = false;

	const settleHostPromise = (work: () => Promise<string>): QuickJSHandle => {
		const deferred = context.newPromise();
		pendingDeferreds.add(deferred);
		void (async () => {
			try {
				const jsonText = await work();
				if (disposed || !pendingDeferreds.delete(deferred)) return;
				const strHandle = context.newString(jsonText);
				try {
					deferred.resolve(strHandle);
				} finally {
					if (strHandle.alive) strHandle.dispose();
					deferred.dispose();
				}
			} catch (error) {
				if (disposed || !pendingDeferreds.delete(deferred)) return;
				const message = error instanceof Error ? error.message : String(error);
				const errHandle = context.newError(message);
				try {
					deferred.reject(errHandle);
				} finally {
					if (errHandle.alive) errHandle.dispose();
					deferred.dispose();
				}
			} finally {
				triggerWake();
			}
		})();
		return deferred.handle;
	};

	let settleCapturedHandle: QuickJSHandle | undefined;
	const ownedHandles: QuickJSHandle[] = [];

	try {
		const hostObj = context.newObject();
		ownedHandles.push(hostObj);

		const modeStr = context.newString(options.mode);
		context.setProp(hostObj, "mode", modeStr);
		modeStr.dispose();

		const globalNameStr = context.newString(options.globalName ?? "skc");
		context.setProp(hostObj, "globalName", globalNameStr);
		globalNameStr.dispose();

		const logFn = context.newFunction("log", (levelHandle, lineHandle) => {
			const level = context.getString(levelHandle);
			const line = context.getString(lineHandle);
			if (logs.length < 200) {
				logs.push(level === "log" || level === "info" ? line : `[${level}] ${line}`);
			}
		});
		context.setProp(hostObj, "log", logFn);
		logFn.dispose();

		if (options.mode === "search") {
			const catalogJson = context.newString(safeJsonEncode(options.catalog));
			context.setProp(hostObj, "catalogJson", catalogJson);
			catalogJson.dispose();
		} else {
			const bridge = options.bridge;
			if (!bridge) throw new Error("Code Mode execute bridge is required");
			const maxToolCalls =
				typeof options.maxToolCalls === "number" &&
				Number.isFinite(options.maxToolCalls) &&
				options.maxToolCalls > 0
					? Math.floor(options.maxToolCalls)
					: CODE_MODE_DEFAULT_MAX_TOOL_CALLS;
			let toolCallsExecuted = 0;

			const callToolFn = context.newFunction("callTool", (nameHandle, argsJsonHandle) => {
				const toolName = context.getString(nameHandle);
				const argsJson = context.getString(argsJsonHandle);
				return settleHostPromise(async () => {
					toolCallsExecuted += 1;
					if (toolCallsExecuted > maxToolCalls) {
						throw new Error(`Code Mode tool call limit exceeded (max ${maxToolCalls} calls per execute).`);
					}
					const parsedArgs = parseGuestArgsObject(argsJson);
					const result = await bridge.callTool(toolName, parsedArgs, abortController.signal);
					return safeJsonEncode(result);
				});
			});
			context.setProp(hostObj, "callTool", callToolFn);
			callToolFn.dispose();

			const readUrlFn = context.newFunction("readInternalUrl", urlHandle => {
				const url = context.getString(urlHandle);
				return settleHostPromise(async () => {
					if (!bridge.readInternalUrl) {
						throw new Error("Resource reading is not available in this Code Mode MCP server.");
					}
					const result = await bridge.readInternalUrl(url, abortController.signal);
					return safeJsonEncode(result);
				});
			});
			context.setProp(hostObj, "readInternalUrl", readUrlFn);
			readUrlFn.dispose();

			const listToolsFn = context.newFunction("listTools", () => {
				return settleHostPromise(async () => safeJsonEncode(await bridge.listTools()));
			});
			context.setProp(hostObj, "listTools", listToolsFn);
			listToolsFn.dispose();

			const sleepFn = context.newFunction("sleep", msHandle => {
				const ms = Math.max(0, Math.min(options.timeoutMs, Math.floor(context.getNumber(msHandle))));
				return settleHostPromise(() => {
					const { promise, resolve, reject } = Promise.withResolvers<string>();
					if (abortController.signal.aborted) {
						reject(new Error("Sleep aborted"));
						return promise;
					}
					const onAbort = (): void => {
						clearTimeout(timer);
						sleepTimers.delete(timer);
						reject(new Error("Sleep aborted"));
					};
					const timer = setTimeout(() => {
						sleepTimers.delete(timer);
						abortController.signal.removeEventListener("abort", onAbort);
						resolve("null");
					}, ms);
					sleepTimers.add(timer);
					abortController.signal.addEventListener("abort", onAbort, { once: true });
					return promise;
				});
			});
			context.setProp(hostObj, "sleep", sleepFn);
			sleepFn.dispose();
		}

		const preludeEval: VmCallResult<QuickJSHandle> = context.evalCode(
			CODE_MODE_PRELUDE_SOURCE,
			"skc-code-mode-prelude.js",
		);
		if (preludeEval.error) {
			const msg = formatGuestError(context, preludeEval.error);
			preludeEval.error.dispose();
			return { text: `Code Mode prelude failed: ${msg}`, logs, isError: true };
		}
		const installerFn = preludeEval.value;
		const installed = context.callFunction(installerFn, context.undefined, hostObj);
		installerFn.dispose();
		if (installed.error) {
			const msg = formatGuestError(context, installed.error);
			installed.error.dispose();
			return { text: `Code Mode prelude init failed: ${msg}`, logs, isError: true };
		}
		const exportsObj = installed.value;
		settleCapturedHandle = context.getProp(exportsObj, "settleCaptured");
		exportsObj.dispose();

		const wrapped = wrapCode(options.code, { finalExpressionToken: CODE_MODE_FINAL_TOKEN });
		const evalResult = context.evalCode(wrapped.source, `skc-code-mode-${options.mode}.js`);
		if (evalResult.error) {
			const isInterrupt = isInterruptedGuestError(context, evalResult.error);
			const msg = formatGuestError(context, evalResult.error);
			evalResult.error.dispose();
			if (isInterrupt || timedOut || options.signal?.aborted) {
				return {
					text: timedOut
						? `Code Mode ${options.mode} timed out after ${options.timeoutMs}ms.`
						: "Code Mode execution cancelled.",
					logs,
					isError: true,
				};
			}
			return {
				text: truncateCodeModeText(logs.length > 0 ? `${logs.join("\n")}\n\n${msg}` : msg),
				logs,
				isError: true,
			};
		}

		const settledCall = context.callFunction(settleCapturedHandle, context.undefined, evalResult.value);
		evalResult.value.dispose();
		if (settledCall.error) {
			const msg = formatGuestError(context, settledCall.error);
			settledCall.error.dispose();
			return { text: truncateCodeModeText(msg), logs, isError: true };
		}

		const completionPromise = settledCall.value;
		ownedHandles.push(completionPromise);

		while (true) {
			if (interrupted || timedOut || abortController.signal.aborted) {
				return {
					text: timedOut
						? `Code Mode ${options.mode} timed out after ${options.timeoutMs}ms.`
						: "Code Mode execution cancelled.",
					logs,
					isError: true,
				};
			}

			while (runtime.hasPendingJob()) {
				const jobResult = runtime.executePendingJobs(1);
				if (jobResult.error) {
					const isInterrupt = isInterruptedGuestError(context, jobResult.error);
					const msg = formatGuestError(context, jobResult.error);
					jobResult.error.dispose();
					if (isInterrupt || timedOut || abortController.signal.aborted) {
						return {
							text: timedOut
								? `Code Mode ${options.mode} timed out after ${options.timeoutMs}ms.`
								: "Code Mode execution cancelled.",
							logs,
							isError: true,
						};
					}
					return {
						text: truncateCodeModeText(logs.length > 0 ? `${logs.join("\n")}\n\n${msg}` : msg),
						logs,
						isError: true,
					};
				}
			}

			const state = context.getPromiseState(completionPromise);
			if (state.type === "fulfilled") {
				const presented = context.getString(state.value);
				state.value.dispose();
				return {
					text: formatPresentedOutput(presented, logs),
					logs,
					isError: false,
				};
			}
			if (state.type === "rejected") {
				const isInterrupt = isInterruptedGuestError(context, state.error);
				const msg = formatGuestError(context, state.error);
				state.error.dispose();
				if (isInterrupt || timedOut || abortController.signal.aborted) {
					return {
						text: timedOut
							? `Code Mode ${options.mode} timed out after ${options.timeoutMs}ms.`
							: "Code Mode execution cancelled.",
						logs,
						isError: true,
					};
				}
				return {
					text: truncateCodeModeText(logs.length > 0 ? `${logs.join("\n")}\n\n${msg}` : msg),
					logs,
					isError: true,
				};
			}

			if (pendingDeferreds.size === 0) {
				return {
					text: "Code Mode script awaited a promise that never settled (no pending host tool call or timer).",
					logs,
					isError: true,
				};
			}

			wake = Promise.withResolvers<void>();
			await wake.promise;
		}
	} finally {
		disposed = true;
		clearTimeout(timeoutTimer);
		options.signal?.removeEventListener("abort", onExternalAbort);
		if (!abortController.signal.aborted) {
			abortController.abort(new Error("Code Mode execution finished"));
		}
		for (const timer of sleepTimers) clearTimeout(timer);
		sleepTimers.clear();
		for (const deferred of pendingDeferreds) {
			deferred.dispose();
		}
		pendingDeferreds.clear();
		settleCapturedHandle?.dispose();
		for (const handle of ownedHandles) {
			if (handle.alive) handle.dispose();
		}
		context.dispose();
		runtime.dispose();
	}
}

export async function runCodeModeSearch(options: CodeModeSearchOptions): Promise<CodeModeSandboxResult> {
	const timeoutMs = clampCodeModeTimeoutMs(options.timeoutMs, CODE_MODE_DEFAULT_SEARCH_TIMEOUT_MS);
	return await runInQuickJsSandbox({
		mode: "search",
		code: options.code,
		catalog: options.catalog,
		timeoutMs,
		signal: options.signal,
	});
}

export async function runCodeModeExecute(options: CodeModeExecuteOptions): Promise<CodeModeSandboxResult> {
	const timeoutMs = clampCodeModeTimeoutMs(options.timeoutMs, CODE_MODE_DEFAULT_EXECUTE_TIMEOUT_MS);
	return await runInQuickJsSandbox({
		mode: "execute",
		code: options.code,
		bridge: options.bridge,
		globalName: options.globalName,
		maxToolCalls: options.maxToolCalls,
		timeoutMs,
		signal: options.signal,
	});
}
