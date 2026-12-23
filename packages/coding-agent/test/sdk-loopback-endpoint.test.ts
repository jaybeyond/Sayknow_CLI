import { describe, expect, it } from "bun:test";
import { isLoopbackEndpointUrl } from "../src/sdk/loopback-endpoint";

describe("session endpoint address", () => {
	it.each([
		"ws://127.0.0.1:49152",
		"ws://localhost:49152",
		"ws://LOCALHOST:49152/",
		"ws://[::1]:49152",
	])("accepts the loopback session endpoint %s", url => {
		expect(isLoopbackEndpointUrl(url)).toBe(true);
	});

	it.each([
		"ws://sdk.example.test:49152",
		"ws://0.0.0.0:49152",
		"ws://192.168.0.10:49152",
		"ws://127.0.0.1.example.test:49152",
		"ws://localhost.example.test:49152",
		"ws://127.0.0.1:49152@sdk.example.test",
		"ws://sdk.example.test#127.0.0.1",
		"ws://user:password@127.0.0.1:49152",
		"wss://127.0.0.1:49152",
		"http://127.0.0.1:49152",
		"127.0.0.1:49152",
		"",
		undefined,
		{ url: "ws://127.0.0.1:49152" },
	])("rejects the session endpoint %p", url => {
		expect(isLoopbackEndpointUrl(url)).toBe(false);
	});
});
