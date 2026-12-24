import { afterEach, describe, expect, test, vi } from "bun:test";
import { type TelegramBotApiOptions, TelegramBotApiTransport } from "../src/telegram";
import type { IncomingUpdate, OutgoingReply, SendResult } from "../src/types";

interface RecordedCall {
	method: string;
	body: Record<string, unknown>;
}

function jsonResponse(value: unknown): Response {
	return new Response(JSON.stringify(value), { headers: { "content-type": "application/json" } });
}

/** Run the transport over a single scripted batch of updates and capture API calls. */
async function runOnce(
	updates: unknown[],
	onUpdate: (update: IncomingUpdate) => Promise<OutgoingReply | string>,
	options: Partial<TelegramBotApiOptions> = {},
	apiResults: Record<string, unknown> = {},
): Promise<RecordedCall[]> {
	const calls: RecordedCall[] = [];
	let served = false;
	let transport: TelegramBotApiTransport;
	const fetchImpl = (async (url: string, init?: { body?: string }) => {
		const method = String(url).split("/").pop() ?? "";
		const body = init?.body ? (JSON.parse(init.body) as Record<string, unknown>) : {};
		calls.push({ method, body });
		if (method === "getUpdates") {
			if (served) {
				transport.stop();
				return jsonResponse({ ok: true, result: [] });
			}
			served = true;
			return jsonResponse({ ok: true, result: updates });
		}
		if (method in apiResults) return jsonResponse(apiResults[method]);
		return jsonResponse({ ok: true, result: true });
	}) as unknown as typeof fetch;
	transport = new TelegramBotApiTransport({ botToken: "t", fetchImpl, ...options });
	await transport.run(onUpdate);
	return calls;
}

const messageUpdate = { update_id: 1, message: { text: "/x", chat: { id: 100 }, from: { id: 100 } } };
const callbackUpdate = {
	update_id: 2,
	callback_query: { id: "cbq", data: "gtr:v1:tok", from: { id: 100 }, message: { message_id: 5, chat: { id: 100 } } },
};

async function sendWithResult(apiResult: unknown): Promise<{ result: SendResult; calls: RecordedCall[] }> {
	const calls: RecordedCall[] = [];
	const fetchImpl = (async (url: string, init?: { body?: string }) => {
		const method = String(url).split("/").pop() ?? "";
		const body = init?.body ? (JSON.parse(init.body) as Record<string, unknown>) : {};
		calls.push({ method, body });
		return jsonResponse(apiResult);
	}) as unknown as typeof fetch;
	const transport = new TelegramBotApiTransport({ botToken: "t", fetchImpl, registerBotCommands: false });
	const result = await transport.send({ chatId: "100", reply: { kind: "chat", text: "hello", parseMode: "HTML" } });
	return { result, calls };
}

describe("TelegramBotApiTransport", () => {
	test("long-polls with callback_query in allowed_updates and registers a hyphen-free command menu", async () => {
		const calls = await runOnce([], async () => "", { registerBotCommands: true });
		const getUpdates = calls.find(c => c.method === "getUpdates");
		expect(getUpdates?.body.allowed_updates).toEqual(["message", "callback_query"]);
		const setCommands = calls.find(c => c.method === "setMyCommands");
		const names = (setCommands?.body.commands as Array<{ command: string }>).map(c => c.command);
		expect(names).toEqual(["sessions", "observe", "presets", "stop", "help", "start"]);
		expect(names.some(n => n.includes("-"))).toBe(false);
	});

	test("registers custom botCommands when provided", async () => {
		const botCommands = [
			{ command: "attach", description: "Attach this chat to the RPC session" },
			{ command: "detach", description: "Detach (session keeps running)" },
		];
		const calls = await runOnce([], async () => "", { registerBotCommands: true, botCommands });
		const setCommands = calls.find(c => c.method === "setMyCommands");
		expect(setCommands?.body.commands).toEqual(botCommands);
	});

	test("sends a chat reply with parse_mode and reply_markup (callbackData -> callback_data)", async () => {
		const calls = await runOnce([messageUpdate], async () => ({
			kind: "chat",
			text: "hi",
			parseMode: "HTML",
			replyMarkup: { inline_keyboard: [[{ text: "Observe", callbackData: "gtr:v1:z" }]] },
		}));
		const send = calls.find(c => c.method === "sendMessage");
		expect(send?.body.text).toBe("hi");
		expect(send?.body.parse_mode).toBe("HTML");
		const markup = send?.body.reply_markup as {
			inline_keyboard: Array<Array<{ callback_data: string; text: string }>>;
		};
		expect(markup.inline_keyboard[0][0]).toEqual({ text: "Observe", callback_data: "gtr:v1:z" });
	});

	test("normalizes callback queries and always answers, sending the chat reply too", async () => {
		const received: IncomingUpdate[] = [];
		const calls = await runOnce([callbackUpdate], async update => {
			received.push(update);
			return { kind: "chat", text: "view", callbackAnswer: { text: "Done." } };
		});
		expect(received[0]).toEqual({
			kind: "callback_query",
			callbackQueryId: "cbq",
			userId: "100",
			chatId: "100",
			messageId: 5,
			data: "gtr:v1:tok",
		});
		const answer = calls.find(c => c.method === "answerCallbackQuery");
		expect(answer?.body).toEqual({ callback_query_id: "cbq", text: "Done." });
		expect(calls.some(c => c.method === "sendMessage")).toBe(true);
	});

	test("answer-only replies answer the callback but never send or edit a chat message", async () => {
		const calls = await runOnce([callbackUpdate], async () => ({
			kind: "callback_answer",
			callbackAnswer: { text: "Not authorized.", showAlert: true },
			sendMessage: false,
		}));
		const answer = calls.find(c => c.method === "answerCallbackQuery");
		expect(answer?.body).toEqual({ callback_query_id: "cbq", text: "Not authorized.", show_alert: true });
		expect(calls.some(c => c.method === "sendMessage")).toBe(false);
		expect(calls.some(c => c.method === "editMessageText")).toBe(false);
	});

	test("answers the callback even when the handler throws (finally path)", async () => {
		const calls = await runOnce([callbackUpdate], async () => {
			throw new Error("boom");
		});
		expect(calls.some(c => c.method === "answerCallbackQuery")).toBe(true);
		expect(calls.some(c => c.method === "sendMessage")).toBe(false);
	});

	test("edit path falls back to sendMessage with identical text/buttons on API failure", async () => {
		const reply: OutgoingReply = {
			kind: "chat",
			text: "refreshed",
			parseMode: "HTML",
			replyMarkup: { inline_keyboard: [[{ text: "Refresh", callbackData: "gtr:v1:r" }]] },
			edit: { messageId: 5 },
		};
		const calls = await runOnce(
			[callbackUpdate],
			async () => reply,
			{ enableEditMessageText: true },
			{ editMessageText: { ok: false } },
		);
		const edit = calls.find(c => c.method === "editMessageText");
		const send = calls.find(c => c.method === "sendMessage");
		expect(edit).toBeDefined();
		expect(send).toBeDefined();
		// Fallback carries the SAME text + buttons as the attempted edit (shared messageBody).
		expect(edit?.body.text).toBe("refreshed");
		expect(send?.body.text).toBe("refreshed");
		const sendMarkup = send?.body.reply_markup as { inline_keyboard: Array<Array<{ callback_data: string }>> };
		expect(sendMarkup.inline_keyboard[0]?.[0]?.callback_data).toBe("gtr:v1:r");
	});

	test("drops oversized callback_data locally (never delivered as a command)", async () => {
		const oversized = "gtr:v1:".concat("a".repeat(80));
		const received: IncomingUpdate[] = [];
		await runOnce(
			[{ update_id: 3, callback_query: { id: "cbq2", data: oversized, message: { chat: { id: 100 } } } }],
			async update => {
				received.push(update);
				return { kind: "callback_answer", callbackAnswer: {}, sendMessage: false };
			},
		);
		// Oversized data is surfaced with an empty `data` so the gateway answer-onlys it as unknown.
		const got = received[0];
		expect(got?.kind === "callback_query" && got.data).toBe("");
	});

	test("send() posts sendMessage with reply body and returns ok true", async () => {
		const { result, calls } = await sendWithResult({ ok: true, result: { message_id: 1 } });
		expect(result).toEqual({ ok: true });
		expect(calls).toEqual([{ method: "sendMessage", body: { chat_id: "100", text: "hello", parse_mode: "HTML" } }]);
	});

	test("send() converts Telegram retry_after seconds to retryAfterMs", async () => {
		const { result, calls } = await sendWithResult({ ok: false, parameters: { retry_after: 3 } });
		expect(result).toEqual({ ok: false, retryAfterMs: 3000 });
		expect(calls[0]?.method).toBe("sendMessage");
	});

	test("send() tells a refused message from a failure that may pass", async () => {
		const refusals = [
			{ ok: false, error_code: 403, description: "Forbidden: bot was blocked by the user" },
			{ ok: false, error_code: 400, description: "Bad Request: chat not found" },
		];
		for (const answer of refusals)
			expect((await sendWithResult(answer)).result).toEqual({ ok: false, rejected: true });
		for (const error_code of [401, 404, 500, 502]) {
			expect((await sendWithResult({ ok: false, error_code })).result).toEqual({ ok: false });
		}
	});

	describe("stop()", () => {
		/** Answers like Telegram: a getUpdates without news stays open until the caller gives up. */
		function longPolling(updates: unknown[], confirm?: () => Promise<Response>) {
			const polls: Array<Record<string, unknown>> = [];
			const polling = Promise.withResolvers<void>();
			const fetchImpl = (async (url: string, init: RequestInit) => {
				if (!url.endsWith("/getUpdates")) return jsonResponse({ ok: true, result: true });
				const body = JSON.parse(String(init.body)) as Record<string, unknown>;
				polls.push(body);
				if (confirm && body.timeout === 0) return await confirm();
				const news = (updates as Array<{ update_id: number }>).filter(
					update => update.update_id >= Number(body.offset),
				);
				if (news.length > 0 || body.timeout === 0) return jsonResponse({ ok: true, result: news });
				const { promise, reject } = Promise.withResolvers<Response>();
				init.signal?.addEventListener("abort", () => reject(init.signal?.reason));
				polling.resolve();
				return await promise;
			}) as unknown as typeof fetch;
			const transport = new TelegramBotApiTransport({ botToken: "t", registerBotCommands: false, fetchImpl });
			return { transport, polls, polling: polling.promise };
		}

		test("ends a running long poll at once", async () => {
			const { transport, polls, polling } = longPolling([messageUpdate]);
			const running = transport.run(async () => "done");
			await polling;
			transport.stop();
			await running;
			// A poll, the confirmation before the command, and the poll that was cut off.
			expect(polls.map(poll => poll.offset)).toEqual([0, 2, 2]);
		});

		test("while a command runs, lets it finish and confirms it so that the next start does not repeat it", async () => {
			const { transport, polls } = longPolling([messageUpdate]);
			let handled = 0;
			await transport.run(async () => {
				handled++;
				transport.stop();
				return "done";
			});
			expect(handled).toBe(1);
			expect(polls).toHaveLength(2);
			expect(polls.at(-1)).toMatchObject({ offset: 2, timeout: 0 });
		});

		test("while a command runs, repeats a confirmation that failed", async () => {
			const { transport, polls } = longPolling([messageUpdate], () => Promise.reject(new Error("offline")));
			await transport.run(async () => {
				transport.stop();
				return "done";
			});
			expect(polls.map(poll => poll.offset)).toEqual([0, 2, 2]);
		});

		test.each([
			[
				"confirms a command before it runs, so that a killed process does not repeat it",
				async () => jsonResponse({ ok: true, result: [] }),
			],
			["runs a command once when Telegram refuses that", async () => jsonResponse({ ok: false, error_code: 500 })],
			["runs a command once when Telegram cannot be reached for that", () => Promise.reject(new Error("offline"))],
		])("%s", async (_title, confirm) => {
			const { transport, polls, polling } = longPolling(
				[{ update_id: 1 }, { ...messageUpdate, update_id: 2 }, { update_id: 3 }],
				confirm,
			);
			const lastRequests: unknown[] = [];
			const running = transport.run(async () => {
				lastRequests.push(polls.at(-1));
				return "done";
			});
			await polling;
			transport.stop();
			await running;
			expect(lastRequests).toEqual([{ offset: 3, limit: 1, timeout: 0 }]);
			// The updates around the command, which the gateway ignores, cost no request of their own.
			expect(polls.map(poll => poll.offset)).toEqual([0, 3, 4]);
		});

		test("ends the pause after an error reply", async () => {
			const answered = Promise.withResolvers<void>();
			const transport = new TelegramBotApiTransport({
				botToken: "t",
				registerBotCommands: false,
				fetchImpl: (async () => {
					setImmediate(answered.resolve);
					return jsonResponse({ ok: false, error_code: 429, parameters: { retry_after: 25 } });
				}) as unknown as typeof fetch,
			});
			const running = transport.run(async () => "unused");
			await answered.promise;
			transport.stop();
			await running;
		});
	});

	describe("when Telegram does not answer normally", () => {
		afterEach(() => {
			vi.useRealTimers();
			vi.restoreAllMocks();
		});

		/** Run the transport against one scripted getUpdates answer and report how often it polled. */
		function poll(answer: () => Promise<Response>) {
			let polls = 0;
			const transport = new TelegramBotApiTransport({
				botToken: "t",
				registerBotCommands: false,
				fetchImpl: (async () => {
					polls++;
					// Without a pause the loop would never yield to this test.
					if (polls > 50) transport.stop();
					return await answer();
				}) as unknown as typeof fetch,
			});
			const running = transport.run(async () => "unused");
			return {
				polls: () => polls,
				async settle() {
					for (let index = 0; index < 50; index++) await Promise.resolve();
				},
				async stop() {
					transport.stop();
					vi.advanceTimersByTime(60_000);
					await running;
				},
			};
		}

		test("pauses after an error reply instead of polling again at once", async () => {
			vi.useFakeTimers();
			const run = poll(async () => jsonResponse({ ok: false, error_code: 409, description: "Conflict" }));
			await run.settle();
			expect(run.polls()).toBe(1);
			vi.advanceTimersByTime(2_000);
			await run.settle();
			expect(run.polls()).toBe(2);
			await run.stop();
		});

		test("waits as long as Telegram asks after a rate limit", async () => {
			vi.useFakeTimers();
			const run = poll(async () => jsonResponse({ ok: false, error_code: 429, parameters: { retry_after: 7 } }));
			await run.settle();
			vi.advanceTimersByTime(6_999);
			await run.settle();
			expect(run.polls()).toBe(1);
			vi.advanceTimersByTime(1);
			await run.settle();
			expect(run.polls()).toBe(2);
			await run.stop();
		});

		test("gives up on a request that is never answered", async () => {
			const deadline = new AbortController();
			const timeout = vi.spyOn(AbortSignal, "timeout").mockReturnValue(deadline.signal);
			const transport = new TelegramBotApiTransport({
				botToken: "t",
				fetchImpl: ((_url: string, init?: RequestInit) =>
					new Promise((_resolve, reject) => {
						init?.signal?.addEventListener("abort", () => reject(init.signal?.reason));
					})) as unknown as typeof fetch,
			});
			const sent = transport.send({ chatId: "100", reply: { kind: "chat", text: "hello" } });
			deadline.abort(new DOMException("The operation timed out.", "TimeoutError"));
			expect(await sent).toEqual({ ok: false });
			expect(timeout).toHaveBeenCalledWith(30_000);
		});
	});
});
