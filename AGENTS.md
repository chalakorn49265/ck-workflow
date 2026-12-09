# ck-workflow

Public source for a Herdr and Pi workflow. The root `package.json` is a private Pi git package whose `pi.extensions` lists both entrypoints. Installing `packages/herdr-team` or `packages/grok-usage` is the selective default. The desktop panel is under `desktop/model-usage`.

Do not add credentials, session logs, caches, or machine-specific paths. Todos come from upstream `@juicesharp/rpiv-todo` 2.16.0 and are not vendored. Pi and Herdr are external runtimes.
