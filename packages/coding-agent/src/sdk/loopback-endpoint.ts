const LOOPBACK_HOSTS: ReadonlySet<string> = new Set(["localhost", "127.0.0.1", "[::1]"]);

/**
 * Session hosts listen on loopback only, so an endpoint file that names any other
 * address must not receive the session token. Every endpoint reader checks this.
 */
export function isLoopbackEndpointUrl(url: unknown): url is string {
	if (typeof url !== "string" || !URL.canParse(url)) return false;
	const { protocol, hostname, username, password } = new URL(url);
	return protocol === "ws:" && !username && !password && LOOPBACK_HOSTS.has(hostname);
}
