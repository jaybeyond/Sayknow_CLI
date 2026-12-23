// Reports whether TLS clients accept a self-signed certificate before and after the env
// module loads.

// Generated for this fixture and used on loopback only.
const KEY = `-----BEGIN PRIVATE KEY-----
MIGHAgEAMBMGByqGSM49AgEGCCqGSM49AwEHBG0wawIBAQQghwE7zthSMnEB4vgk
xsW9d/z8Xi47MdDUaI/rdoECPsmhRANCAASuO9nY1Zh71nfOBoEfyp9COWgXLq6v
vZCwzVWvF8n8MLSc3soIkIr3EEOLlIhkTME4Y/rDpphn1+qZSHSN18l0
-----END PRIVATE KEY-----`;
const CERT = `-----BEGIN CERTIFICATE-----
MIIBOzCB4qADAgECAgkAh6iU+Tp25X8wCgYIKoZIzj0EAwIwGDEWMBQGA1UEAwwN
c2tjLXRlc3Qtb25seTAgFw0yNjEyMjMwOTQzMjNaGA8yMTI2MTEyOTA5NDMyM1ow
GDEWMBQGA1UEAwwNc2tjLXRlc3Qtb25seTBZMBMGByqGSM49AgEGCCqGSM49AwEH
A0IABK472djVmHvWd84GgR/Kn0I5aBcurq+9kLDNVa8XyfwwtJzeygiQivcQQ4uU
iGRMwThj+sOmmGfX6plIdI3XyXSjEzARMA8GA1UdEQQIMAaHBH8AAAEwCgYIKoZI
zj0EAwIDSAAwRQIgIdwBS9cG2GrK/6BpXB7Dwf46sRov9OfPhfZEDnm1LAwCIQCk
kGLZN8AszcUthO37CzedB+dI4v9whCMVoLmCVTNHQg==
-----END CERTIFICATE-----`;

async function check(port: number): Promise<{ fetch: boolean; webSocket: boolean }> {
	const fetched = await fetch(`https://127.0.0.1:${port}/`, { keepalive: false }).then(
		response => response.ok,
		() => false,
	);
	const { promise, resolve } = Promise.withResolvers<boolean>();
	const socket = new WebSocket(`wss://127.0.0.1:${port}/`);
	socket.onopen = () => resolve(true);
	socket.onerror = () => resolve(false);
	const webSocket = await promise;
	socket.close();
	return { fetch: fetched, webSocket };
}

const server = Bun.serve({
	port: 0,
	hostname: "127.0.0.1",
	tls: { key: KEY, cert: CERT },
	fetch: (request, host) => (host.upgrade(request) ? undefined : new Response("ok")),
	websocket: { message() {} },
});
const port = Number(server.port);
const before = await check(port);
await import("../../src/env");
console.log(JSON.stringify({ before, after: await check(port) }));
process.exit(0);
