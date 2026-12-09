# Quotas and estimates

The desktop panel has three bars. A number is an authoritative pool or balance reading only when the helper says the reading is live. Anything else is labeled, or it is not drawn as that pool.

## Grok

The helper reads the Grok CLI billing endpoint with your local credential. A fresh `creditUsagePercent` is the weekly pool used percent. The product rows are a breakdown, not a second pool.

If the credential is missing or expired, or the service cannot be reached, the bar is unknown or stale. A previous cache can be shown as stale, with its age. It is not a live match. Local session tokens are never drawn as the weekly pool. A failure is not turned into 0 percent.

The Pi footer in `packages/grok-usage` uses the same rule: a failed refresh is stale or unknown, not a live percent.

## DeepSeek

The panel reads the account balance endpoint with the key in Pi's local auth file. Today's spend figure is an estimate from Pi's session logs, converted for display. It is not a second balance API. If the balance call fails, the panel does not invent a balance.

## GPT

A fresh reading from the Codex usage endpoint is the plan window. If that call fails, a Codex status line or a fresh session `rate_limits` record can stand in, and the tooltip says which source it used. An old or missing record is not presented as a live window.

## What is not included

No live balance, no usage cache, and no auth file is in this repository. Running the tests does not contact those services.
