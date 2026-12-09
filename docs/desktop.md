# Desktop panel

`desktop/model-usage` is a Herdr mod. Herdr must already be installed. This repository does not ship Herdr, a personal layout, or generated type declarations.

The Grok helper is `grok-fetch.mjs` in the same folder. `paths.js` joins that name under the Herdr app home: `mods/model-usage/grok-fetch.mjs`. A `helper.json` name is accepted only when it is a relative file name. Absolute paths are ignored.

Optional `GROK_USAGE_PROXY` and `GPT_USAGE_PROXY` add a proxy candidate. Standard proxy environment variables are also honored. No local port is assumed.

The panel reads local auth files only when Herdr runs it. Those files are yours. They are not part of the install copy.
