# Grok usage footer

Optional Pi footer for the Grok weekly pool. It reads the same billing helper as the desktop panel.

Install from this directory with `pi install .` or load it once with `pi -e .`. Credentials come from `grok login` or the local token variable. None are stored here.

A failed refresh is shown as stale or unknown. It is not left looking like a live percent.

Proxy selection uses the process proxy environment and optional `GROK_USAGE_PROXY`, then a direct connection. No local port is assumed.
