# Cadsense Weaver

A local-only desktop app for working with AI agents. It is not a coding app. It began as a fork of T3 Code, so internal names such as `@t3tools/*` and `T3CODE_*` remain.

One Electron app starts its own bundled server on `127.0.0.1` and stops it on quit. There is no remote access, account, mobile app, hosted web app, separate server, telemetry, Git integration or in-app undo. Do not add any of these back unless asked.

## Safety

- `~/.t3` belongs to the developer's real T3 Code. Never write to it or start this app or its server against it. Set `T3CODE_HOME` to a temporary folder for every run.
- Stop only processes you started, by PID. Never kill by name or pattern.
- Loopback is not trust: keep session, Origin and Host checks.
- Never edit or renumber database migrations. Old stored events must still decode.

## Where code lives

- `apps/desktop`: Electron shell; starts and owns the server.
- `apps/server`: agent sessions, orchestration, storage, agent tools.
- `apps/web`: the React UI shown in the desktop window.
- `packages/contracts`: typed messages between UI and server. Change these first.
- `packages/client-runtime`: UI-side connection and state.
- `packages/provider-*`: one adapter per agent. Provider quirks stay here.
- `packages/shared`: shared utilities, imported by subpath.
- `apps/server/node_modules/effect`: Effect's installed source and docs. Start with its `AGENTS.md`.

## Working here

- Prefer the smallest change. Delete rather than disable.
- Server features are Effect services; read `docs/internals/02_effect-services.md` first.
- Inferred types over annotations. No `any`.
- Put user-facing text in `apps/web/src/i18n` and run `vp run i18n:check`.
- No continuously repainting animations.

## Checking

- `vp run check <paths>` formats, lints and type checks.
- `vp test run <files>` runs tests. Run one heavy command at a time.
- `vp run dev:desktop` runs the app. `vp run build:desktop` builds it.
