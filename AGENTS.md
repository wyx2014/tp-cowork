# AGENTS.md

TP Cowork (`wyx2014/tp-cowork`) is a desktop office assistant built as external Cordis plugins over the sibling `deepseek-harness` fork (`wyx2014/deepseek-harness`, branch `feat/tpcowork-workbench-ui`). Read [README.md](README.md) for product overview; read [docs/windows-github-actions.md](docs/windows-github-actions.md) and [docs/kylin-linux-github-actions.md](docs/kylin-linux-github-actions.md) before changing packaging, branding, or release workflows.

## Sibling harness, versioning, and release boundaries

**Two-repository sibling layout.** Product code lives in this repository (`main`) and desktop/runtime base changes live in `../deepseek-harness` (`feat/tpcowork-workbench-ui`), placed as sibling directories under one parent folder. Build scripts resolve `../deepseek-harness` via [scripts/package-command.mjs](scripts/package-command.mjs) and [scripts/check-worktree.mjs](scripts/check-worktree.mjs) verifies both checkouts are independent Git repositories with no symlinks escaping either tree; isolated worktrees without a sibling `../deepseek-harness` cannot run harness-coupled builds or full packaging suites.

**Authoritative product version.** Root [package.json](package.json) `version` is the single source of truth read by [scripts/product-version.mjs](scripts/product-version.mjs) and bumped via `npm run version:bump` ([scripts/bump-version.mjs](scripts/bump-version.mjs)). Release builds default `PACKAGE_BUILD_VERSION` to `release` (or `auto` for dated CI builds, or an explicit semver without `+` metadata). Because [plugins/tpcowork-ui/build.mjs](plugins/tpcowork-ui/build.mjs) embeds the resolved product version into the committed `plugins/tpcowork-ui/client.js`, rebuild `tpcowork-ui` whenever the product version changes so `client.js` stays in sync with `package.json`.

**Installer plugin scope.** Windows and Linux `full` read [desktop-product.json](desktop-product.json), Linux `standard` reads [desktop-product.linux.json](desktop-product.linux.json), and Linux `basic` reads [desktop-product.linux-basic.json](desktop-product.linux-basic.json) (zero product plugins). Every Windows and Linux installer strictly excludes `@tpcowork/dsh-computer-use` and `@deepseek-ai/dsh-computer-use`, enforced by [scripts/packaged-computer-use.mjs](scripts/packaged-computer-use.mjs).

**In-place harness branding.** `scripts/desktop-branding.mjs` mutates files and icon assets inside `../deepseek-harness` before desktop compilation and packaging. Save or stash uncommitted work in the sibling harness before running `npm run desktop:brand`, `npm run build:win`, or `npm run build:linux`; use `npm run desktop:preview` (`--stage`) to inspect branded desktop output under `.desktop-build/branded-desktop` without modifying `../deepseek-harness`.

## Repository layout

```
.github/workflows/
  windows-installer.yml        Windows x64 NSIS build, EXE install/upgrade smoke, prerelease
  verify-windows-installer.yml Re-run install/UI verification on an existing installer artifact
  kylin-linux.yml              Ubuntu 22.04 x64 DEB build (standard/basic/full), GUI smoke, prerelease
branding/                      Source PNG icons (icon.png, icon-macos.png) for desktop-branding.mjs
desktop-product.json           Windows / Linux full bundle manifest (12 bundles, appId com.tparuyi.tpcowork.dsh)
desktop-product.linux.json     Linux standard bundle manifest (12 bundles, displayName "TP Cowork")
desktop-product.linux-basic.json  Linux basic manifest (0 bundles, Harness defaults only)
docs/                          Product and CI guides (login, navigation, suggestions, skill API relay, packaging)
plugins/                       External Cordis plugins (@tpcowork/dsh-* plus locally maintained dsh-pet)
  tpcowork-core/               Host-only product identity (persona.md), SkillHub hub-model & opt-in static DeepSeek
  tpcowork-ui/                 Host + Client branding, Zai Light/Dark theme, login gate, full-window settings, nav
  tpcowork-workbench/          Host-only plain-JS task completion reminders on present results and turn-stopping
  tpcowork-browser/            Host + Client + Electron desktop bridge (WebView/headless browser, zoom, diagnostics)
  tpcowork-toolbox/            Host + Client + Hub bridge: skills, MCP, teams catalog, Hub store, API relay, call
  tpcowork-automation/         Host + Client scheduled tasks/reminders, Croniter recurrence, executor, cron tool
  tpcowork-memory/             Host + Client workspace-scoped cross-session Markdown memory (enabled by default)
  tpcowork-archives/           Host + Client archive management settings, auto-archive scan, workspace hiding
  tpcowork-usage/              Host + Client local session token/activity/model statistics
  tpcowork-diagnostics/        Host log files + main-process 10 MiB diagnostic ZIP exporter (bundled by browser)
  tpcowork-experts/            Host + Client multi-agent expert team runner on DSH workflow/spawn subagents
  tpcowork-computer-use/       Optional local-dev-only Computer Use (@trycua/cua-driver); excluded from installers
  dsh-pet/                     Locally maintained desktop pet fork (upstream 0.4.9, own pnpm-lock.yaml and tsdown)
scripts/                       Dev launcher, branding, versioning, plugin CLI wrapper, packaging, and smoke scripts
  tests/                       node:test packaging/helper suites and Vitest browser/UI regression configs (*.config.mjs)
```

Product plugin contracts live in each plugin's `README.md`. Checked-in guides cover [Windows CI](docs/windows-github-actions.md), [Linux CI](docs/kylin-linux-github-actions.md), [login gate](docs/login-page.md), [home task suggestions](docs/home-suggestions.md), [sidebar navigation](docs/sidebar-navigation.md), and [skill API auth relay](docs/toolbox/skill-api-auth.md).

## Commands

```sh
npm ci                                  # install root tools (Node >=24, playwright-core, locked pnpm 11.28.5)
npm run dev                             # auto-detect git changes across product + harness, rebuild needed layers, launch (macOS/Windows)
npm start                               # alias for npm run dev
npm run dev:plugins                     # force-rebuild product plugins and launch without re-enabling disabled bundles
npm run dev:rebuild                     # force full rebuild of sibling harness + product plugins and launch
npm run dev -- --plan                   # print planned build/launch steps without executing
npm run version:bump -- --dry-run       # preview next rc version from package.json; add [target] and optional --tag
npm run desktop:brand                   # apply branding/ icons and product text into ../deepseek-harness
npm run desktop:preview                 # stage branded preview in .desktop-build/branded-desktop without touching harness
npm run build:win -- --plan             # print Windows packaging steps (real build requires Windows x64 + VS C++ tools)
npm run build:linux -- --plan           # print Linux packaging steps (supports --variant standard|basic|full; real build requires Linux x64)
npm run test:packaging                  # node:test suite for version, branding, dev launcher, worktree, CSS, and Win/Linux packagers
node scripts/check-worktree.mjs         # verify independent sibling git repos and worktree-contained symlinks
node scripts/desktop-plugin.mjs install|remove|list [base|<plugin>|all]  # manage link: plugins in initialized desktop profile
node scripts/build-browser.mjs          # build tpcowork-browser + native Electron bridge and re-bundle desktop shell
node scripts/build-toolbox.mjs [--install] [--smoke]  # clean build of targeted harness client libs + toolbox + experts
node scripts/prepare-toolbox-runtime.mjs [--download] # stage pinned Playwright Chromium archive and hash-locked Python runtime
node plugins/tpcowork-ui/build.mjs --check            # verify committed client.js, upstream.css, upstream-classes.json are fresh
node plugins/<dir>/build.mjs [--typecheck]            # build/typecheck TS plugins (archives, automation, computer-use, diagnostics, memory, toolbox, usage)
npm --prefix plugins/<dir> test         # run plugin unit/integration tests (Vitest via ../../../deepseek-harness or node:test for browser/dsh-pet)
pnpm --dir plugins/dsh-pet install --frozen-lockfile --ignore-scripts && npm --prefix plugins/dsh-pet run build  # build dsh-pet
npm --prefix plugins/dsh-pet run prepack # full dsh-pet gate: build, typecheck, lint, check:cycles, check:runtime, format:check, prepack-check, check:openapi
```

Vitest configs without a plugin `test` script (`plugins/tpcowork-core`, `plugins/tpcowork-ui`, `plugins/tpcowork-workbench`) and browser UI suites in `scripts/tests/*.config.mjs` run through `../deepseek-harness/node_modules/vitest/vitest.mjs` (pass `--configLoader native --cache=false` for `tpcowork-ui` and browser suites; `scripts/tests/installed-ui.config.mjs` runs from repo root, while configs with bare harness devDependency imports such as `tpcowork-ui/vitest.config.ts` run from `../deepseek-harness`).

### Host sandbox failures

If a required `gh`, `npm`, `pnpm`, Electron, Playwright, build, or test command fails because the sandbox blocks credentials, network, IPC, or desktop/browser spawning, retry unchanged with the narrowest host escalation. Require sandbox evidence; never bypass test failures, login guards, or packaging checks.

### Run relevant checks locally

Match verification to the changed surface and report only commands actually run:
- **Packaging, versioning, branding, or launcher changes:** run `npm run test:packaging`, `npm run build:win -- --plan`, and `npm run build:linux -- --plan` before pushing (when a sibling `../deepseek-harness` checkout is absent, run the standalone `node --test` files directly and note the skipped harness-coupled tests).
- **UI changes (`plugins/tpcowork-ui`):** rebuild with `node plugins/tpcowork-ui/build.mjs`, verify `node plugins/tpcowork-ui/build.mjs --check`, run `tpcowork-ui` Vitest, and run the matching `scripts/tests/<feature>.config.mjs` browser regression.
- **TypeScript plugins (`tpcowork-archives`, `tpcowork-automation`, `tpcowork-computer-use`, `tpcowork-diagnostics`, `tpcowork-memory`, `tpcowork-toolbox`, `tpcowork-usage`):** run `node plugins/<dir>/build.mjs --typecheck`, `node plugins/<dir>/build.mjs`, `npm --prefix plugins/<dir> test`, and any `artifact-smoke.mjs` when present.
- **Plain-JS plugins (`tpcowork-core`, `tpcowork-workbench`) and `tpcowork-browser` / `tpcowork-experts`:** run each plugin's `check` / `build` / `typecheck` scripts and its Vitest or `node:test` suites.
- **`plugins/dsh-pet`:** run `npm --prefix plugins/dsh-pet run test` and `typecheck`/`lint`/`check:runtime` (or `prepack` before shipping assets or API changes).
- **Windows CI UI failures:** download the failed `installed-ui-<run_id>` artifact (`report.json` + screenshots) first; when fixing verification scripts only, re-test the existing EXE with `.github/workflows/verify-windows-installer.yml` instead of triggering a full rebuild.

## Secrets and deployment config

- **Default model routing is SkillHub-managed.** After SkillHub login, Host fetches `/tpcoworkapi/client-config` and loads the account's personal New API gateway and models into Host memory; logout, account switch, or expiry removes managed models and revokes gateway authorization. Static DeepSeek deployment is opt-in only via `TPCOWORK_MODEL_SOURCE=static` (`TPCOWORK_DEEPSEEK_BASE_URL`, `TPCOWORK_DEEPSEEK_API_KEY`). [scripts/stage-core-bundle.mjs](scripts/stage-core-bundle.mjs) always regenerates `deployment.local.json` in a disposable staging directory and never copies or leaks a developer's local `plugins/tpcowork-core/deployment.local.json`.
- **Hub environment:** `TPCOWORK_HUB_ENV` selects `local`, `test`, or `production` from [plugins/tpcowork-toolbox/hub-environments.json](plugins/tpcowork-toolbox/hub-environments.json) at build time (`lib/hub.json`). Installers default to `test` (`production` uses the unified `https://isp.tpasset.com` Hub and `https://isp.tpasset.com/dlt-cowork/dlt/sso/handler` SSO portal).
- **Optional packaged service configs:** `TPCOWORK_IMAGE_EXTRACT_API_URL`, `TPCOWORK_IMAGE_EXTRACT_MODEL`, and `TPCOWORK_IMAGE_EXTRACT_API_KEY` (or ignored `plugins/tpcowork-toolbox/image-extract.local.json`) configure `image-extract`; `TPCOWORK_CISCO_QUERY_URL` and `TPCOWORK_CISCO_DIAL_URL` (or ignored `plugins/tpcowork-toolbox/cisco-call.local.json`) configure Cisco office phone MCP into Host-only `lib/*.local.json` (`0600`).
- **CI and launch environment:** `HARNESS_READ_TOKEN` (if harness fork is private), `PACKAGE_DEPLOYMENT` (`standalone` | `test` | `production`), `PACKAGE_POLICY_ORIGIN`, `PACKAGE_LOGIN_ORIGINS`, `DSH_HOME` (default `../deepseek-harness/apps/desktop/.desktop-build/development/home`), `DSH_DESKTOP_USER_DATA_DIR`, `DSH_DESKTOP_BUILD_CACHE_DIR`, `DSH_PERMISSION_MODE`, `TPCOWORK_APP_VERSION`.
- **Skill API auth relay:** Host enforces SkillHub's enterprise domain allowlist (`client-config.skillAuth`, merged with `hub` and static `tpcoworkhub.apis`), exposes `DSH_TPCOWORK_API_URL`, process-scoped `DSH_TPCOWORK_API_KEY`, compatibility placeholder aliases (`DSH_TPCOWORK_TOKEN_PLACEHOLDER` = `{{RAW_TOKEN}}`, `DSH_TPCOWORK_BEARER_PLACEHOLDER` = `{{BEARER_TOKEN}}`), and `DSH_TPCOWORK_PYTHON` (with pre-installed `tpcowork_auth.py`), and substitutes `{{RAW_TOKEN}}` / `{{BEARER_TOKEN}}` (or auto-injects `Authorization: Bearer` when no placeholder or custom `Authorization` is present) across `tp_auth_fetch` and `/forward` ([docs/toolbox/skill-api-auth.md](docs/toolbox/skill-api-auth.md)). Never log or expose user bearer tokens in skill env, chat, or logs.
- **Never commit secrets or local state.** `.gitignore` excludes `.env`, `.env.*` (except example/sample/template), `*.local.json`, `*.local.yml`, `*.local.yaml`, `.credentials.y*ml`, `*.pem`, `*.p12`, `*.pfx`, `plugins/tpcowork-core/model.patch.yml`, `model.js`, `hub-model.js`, `plugins/tpcowork-toolbox/runtime/`, `plugins/dsh-pet/runtime/electron-helper/shared-core.js`, `lib/`, `dist/`, `.desktop-build/`, and `artifacts/`.

## Conventions

- **ESM and Node 24 everywhere:** root and every plugin use `"type": "module"` and target Node `>=24`.
- **Plugin naming and manifests:** product plugins are named `@tpcowork/dsh-<name>` in `plugins/tpcowork-<name>/` (exception: `dsh-pet` in `plugins/dsh-pet/`). Every installable bundle declares `dsh.bundle.patch` (pointing to `cordis.patch.yml`) and, if it ships browser UI, `dsh.client` plus an `./client` export. Declare DSH runtime modules in `peerDependencies` pinned to the sibling harness version (`@deepseek-ai/cordis` and `@deepseek-ai/dsh-*`); put runtime libraries that must ship inside the tarball into `dependencies` / `bundleDependencies` (desktop runtime installation does not auto-install missing peer dependencies, e.g. `tpcowork-toolbox` and `tpcowork-computer-use`).
- **Cordis patch and lifecycle discipline:** register every contribution through `ctx.effect()` / `ctx.on()` so disabling or unloading a plugin leaves zero listeners, timers, styles, or DOM artifacts. In `cordis.patch.yml`, use `!!js` (never `!js`), remember that patching an entry's `config` replaces the entire object (restate base fields when overriding, as in `plugins/tpcowork-ui/cordis.patch.yml`), and never put trailing inline comments on `id:` lines (especially in `plugins/dsh-pet/cordis.patch.yml`, where store submission regex checks require a newline directly after the ID).
- **Host vs Client compiler and module boundaries:** browser entries (`lib/client.js`, `plugins/tpcowork-ui/client.js`) are `window.__ModuleLoader__.load(...)` factories loaded by DSH's client module loader — never import them directly in Node. Multi-face TypeScript plugins (`tpcowork-automation`, `tpcowork-toolbox`, `tpcowork-usage`) keep `tsconfig.host.json` and `tsconfig.client.json` explicit.
- **UI styling and generated outputs:** never hand-edit generated `plugins/tpcowork-ui/client.js`, `upstream.css`, or `upstream-classes.json`; edit sources under `plugins/tpcowork-ui/src/`, `styles.css`, `theme.json`, and `locale/*.json`, then run `node plugins/tpcowork-ui/build.mjs`. Keep CSS overrides scoped under `body[data-tpcowork-ui]`, supply paired `light` and `dark` values for every token in `theme.json`, keep product copy in `locale/en.json` and `locale/zh.json`, and use `data-testid` attributes (not localized labels) for smoke-test selectors. Rebuild `tpcowork-ui` after rebuilding `../deepseek-harness` client CSS Modules.
- **Desktop main-process bridges stay minimal:** `plugins/tpcowork-browser` builds the sole product main-process desktop payload (`apps/desktop/lib/tpcowork-browser/desktop.js`), hosting browser automation, window zoom (`windowZoom`), and diagnostics export (`diagnostics`) without launching the browser until browser tools are used; `plugins/tpcowork-toolbox` builds the Hub auth desktop bridge (`apps/desktop/lib/tpcoworkhub/desktop.js`).
- **Development desktop profile rules:** quit any running TP Cowork instance before running `npm run dev` or `scripts/desktop-plugin.mjs` (`dev-desktop.mjs` rejects a live Electron `SingletonLock`). Manage development plugins through `scripts/desktop-plugin.mjs` (never hand-edit `$DSH_HOME/profiles/desktop/package.json`); note `dev-desktop.mjs` builds and links 12 default dev plugins (`core`, `ui`, `workbench`, `browser`, `toolbox`, `automation`, `memory`, `archives`, `usage`, `diagnostics`, `experts`, `pet`), while `desktop-plugin.mjs install all` includes `computer-use` as well. Never re-enable bundles the user explicitly disabled.
- **Packaging and offline runtime invariants:** installers run completely offline without host Node.js or Python. Toolbox bundles a pinned Playwright Chromium archive (`runtime/browsers.tar.gz` + SHA-256) and hash-locked Python wheel requirements (`plugins/tpcowork-toolbox/runtime-scripts/requirements-*.txt`). Windows and Linux build scripts clear prior installer outputs before building, stage/extract the built artifact into a temporary directory, smoke the real runtime, emit `build-info.json` + `.sha256`, and verify checksums before upload or prerelease publication. Linux builds run on Ubuntu 22.04 x64 and always record `kylinMachineVerified: false` — real Kylin Desktop verification remains required on target hardware.
- **Line endings and whitespace:** `.gitattributes` enforces LF (`* text=auto eol=lf`) except vendored binary/raw trees (`plugins/tpcowork-browser/vendor/** -text`, `*.patch -text`). Keep text files LF with exactly one trailing newline and verify with `git diff --cached --check`.

## Defensive patterns

- **Authentication and login gate:** Desktop login validity is server-driven (no local midnight auto-logout) and is enforced in Host on startup, account reads, internal API calls, Skill Store/gateway requests, and model invocation; manual custom models cannot bypass login. Transient startup/wake network failures keep the stored session optimistically while scheduling bounded background re-verification and re-checking on `online`, `visibilitychange`/`focus`, and Electron `powerMonitor` wake/unlock; any server `401` or empty `users:me` immediately revokes the session, models, and MCPs. In UI, `LoginGate`, first-run onboarding, and model onboarding share `acquireOverlayInert` so dismissing any overlay cannot unlock the workspace while unauthenticated ([docs/login-page.md](docs/login-page.md)).
- **Skill API relay confinement:** [plugins/tpcowork-toolbox/src/host/tpcoworkhub/relay.ts](plugins/tpcowork-toolbox/src/host/tpcoworkhub/relay.ts) listens only on `127.0.0.1`, validates `X-TPCowork-Key`, restricts targets to whitelisted `tpcoworkhub.apis` prefixes (rejecting path traversal), never follows 3xx redirects with credentials, and strips Cookie / `Set-Cookie` headers ([docs/toolbox/skill-api-auth.md](docs/toolbox/skill-api-auth.md)).
- **Browser and file isolation:** Embedded browser guests enforce `sandbox` and `contextIsolation` with no Node/DSH preload. Tool `outputPath` values must stay relative inside the active session workspace, rejecting traversal, escaping symlinks, and overwriting existing files.
- **Diagnostics hygiene:** [plugins/tpcowork-diagnostics](plugins/tpcowork-diagnostics/README.md) is self-contained (Plan A): Host provides `ctx.tpcoworkDiagnostics` with rolling `host-*.jsonl` logs (`0o600`), Electron main-process writes `$DSH_HOME/logs/desktop-runtime.json` and `main-*.jsonl`/`renderer-*.jsonl` via the browser desktop bridge, and all outputs mask credentials (`sk-`, `gh[pousr]_`, `AKIA`, `xox`, `AIza`, JWT and 2-segment SkillHub tokens, PEM private keys, Bearer/Basic, cookies, prefixed/named secret keys, and any-scheme URL credentials/query secrets) via structured redaction before writing logs or archives, reject symlinked log directories/files, cap diagnostic bundles at 10 MiB, and stream ZIPs atomically with mode `0600`.
- **Automation durability and ownership:** [plugins/tpcowork-automation](plugins/tpcowork-automation/README.md) serializes mutations, rejects corrupted persistence rather than wiping data, verifies explicit `plugin:tpcowork-automation/run` ownership before deleting any session (never treating `ownsSession: true` alone as deletion authority), and blocks recursive scheduling inside active automation turns and subagents.

## Type safety and documentation

Compile TypeScript plugins cleanly with `build.mjs --typecheck` (or plugin `typecheck` scripts) and syntax-check plain-JS plugins with `node --check`. Write direct, concrete JSDoc and comments that state contracts, invariants, failure modes, and ownership rather than narrating control flow or history.

Update the owning plugin `README.md` or `docs/` page in the same change when altering behavior, config, or workflows. Use relative Markdown links and verify every linked path exists in this repository (do not copy unverified or retired doc paths from older plugin notes).

## Editing these instructions

`CLAUDE.md` symlinks `AGENTS.md` at repository root; always edit `AGENTS.md`. Keep each rule concise, current-state, and backed by verified paths, scripts, and configs in this repository; put plugin-specific detail in the owning plugin's `README.md` or under `docs/` and link there.

## Vendored and upstream-derived code

- [plugins/tpcowork-browser/vendor/](plugins/tpcowork-browser/vendor/UPSTREAM.md) holds pinned upstream-derived ZCode/Playwright/Lucide files (`UPSTREAM.md`, `NOTICE.md`, `reference.json`) protected with `-text` in `.gitattributes`. Preserve upstream Apache-2.0 / third-party notices and update provenance records when refreshing vendored files.
- [plugins/dsh-pet/](plugins/dsh-pet/README.md) is a locally maintained fork of upstream `dsh-pet` `0.4.9` (commit `1471bb6`) with its own `pnpm-lock.yaml`, `LICENSE`, and CC BY-NC-SA 4.0 artwork attribution notices. Keep its license/attribution files intact and build/check it through its own `package.json` scripts.
