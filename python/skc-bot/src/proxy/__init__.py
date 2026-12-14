"""gh-proxy: PAT-holding companion service for skc-bot.

skc-bot container holds zero credentials; every GitHub side-effect (REST +
git clone/fetch/push) flows through this service over an HMAC-authenticated
internal channel. See `skc_bot.proxy.server` for the request surface.
"""
