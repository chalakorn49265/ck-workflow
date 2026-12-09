// Test-only resolver: the extension sources use bundler-style extensionless relative
// imports (`./config`), which Node's ESM loader rejects. Pi bundles them, so keep the
// sources as they are and let `node --test` resolve `./x` to `./x.ts` here.
import { existsSync } from "node:fs";
import { registerHooks } from "node:module";
import { dirname, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

registerHooks({
  resolve(specifier, context, nextResolve) {
    const relative = specifier.startsWith(".") && context.parentURL?.startsWith("file:");
    if (relative && !/\.[cm]?[jt]s$/i.test(specifier)) {
      const base = pathToFileURL(resolve(dirname(fileURLToPath(context.parentURL)), specifier)).href;
      for (const candidate of [`${base}.ts`, `${base}/index.ts`]) {
        if (existsSync(fileURLToPath(candidate))) return nextResolve(candidate, context);
      }
    }
    return nextResolve(specifier, context);
  },
});
