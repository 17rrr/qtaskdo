# qtaskdo

Private project repository.

## Agent skills

### Issue tracker

Issues live as GitHub Issues in this repo. See `docs/agents/issue-tracker.md`.

### Triage labels

Five canonical triage roles, label strings equal to role names. See `docs/agents/triage-labels.md`.

### Domain docs

single-context. See `docs/agents/domain.md`.

### DSH plugin docs

Read the [DSH plugin development standards](docs/dsh/plugin-standards.md) before editing or reviewing `dsh-plugin/` or another DSH plugin. The baseline is DSH `0.2.2-rc.3`; consult the target release's official docs when upgrading.

- [qtaskdo compliance review](docs/dsh/qtaskdo-review.md) — verified implementation, deviations, and retest checklist.
- [Historical research](docs/research/2026-11-19-dsh-plugin-requirements.md) — version-specific background, not the current audit.

### Other docs

Read on demand, only for the area the task touches:

- `docs/architecture.md` — layer diagram, dependency rules, module ownership, and where new code goes.
- `docs/handoff.md` — current architecture, verified state, and known gotchas.
- `docs/agents/external-agent-api.md` — HTTP API contract for external agents.
- `docs/migrating-to-another-machine.md` — moving data and reinstalling the plugin.

## Development conventions

### Engineering principles

始终以干净、模块化的方式构建代码，并采用适当的架构和关注点分离。永远不要仅仅因为我要求就简单地拼凑一个功能。如果你找不到一种自然的方式来构建它，并且你建议进行重构以使整个系统更加干净，请提前停止工作并说明情况。

审查长期维护性时，先读当前工作树，沿实际调用链判断逻辑、可读性、模块边界及领域抽象。区分「功能不存在」「功能存在但有缺陷」「尚未实测」；报告可复现的技术债时，在本轮修复并补所属层的回归。跨模块可以分工，但接口、迁移和端到端结果由主负责人统一核对。

### Reuse before writing (不要重复造轮子)

Before writing a helper, work down this ladder and stop at the first rung that holds:

1. **Already in this repo?** Search `src/` for the helper, type, or pattern first. Re-implementing something a few files over is the most common duplication. Two copies of the same function are a bug, not a style choice.
2. **Node built-in?** `node:sqlite`, `node:http`, `node:test`, `node:fs`, `AbortSignal.timeout`, `Intl.DateTimeFormat`, `crypto.timingSafeEqual`, `structuredClone`, ... Check the Node docs for the current version before hand-rolling.
3. **An already-installed dev dependency?** Use it; do not add another for the same job.
4. **A maintained upstream project?** Search GitHub before writing it yourself — see the rule below.
5. **Write it, and keep it in one place.** If a second caller appears, move it to a shared module instead of copying.

Search GitHub first for anything non-trivial (a parser, a client, a CLI wrapper, a protocol implementation):

- Look for an actively maintained project with a license compatible with this repo (MIT/Apache-2.0/BSD), real tests, and a release within the last year.
- Prefer the upstream project's own repo and docs over blog posts or generated wrappers.
- Weigh it against the zero-runtime-dependency rule: a runtime dependency needs an ADR that names the alternative you rejected and why. A dev-only tool (like `dependency-cruiser`) is cheaper and usually the right first step.
- If you copy code instead of depending on it, record the source URL, license, and commit in a comment, and keep the copy small enough to audit.
- Do not vendor a whole library to use one function; do not re-implement a library that already does the job correctly.

What legitimately stays hand-written in this repo, with the reason recorded in the file: the Chaoxing cookie jar (Node `fetch` keeps no cookie store), the HTML block helpers (no DOM dependency, regex-based by design), and the `time.ts` zone math (Node has `Temporal`, but TypeScript lacks types for it under `erasableSyntaxOnly`). Do not "simplify" these into a new dependency without an ADR.

### Runtime and dependencies

- Node.js >= 24 (`engines`). The app runs TypeScript directly through Node type stripping; there is no build step for `src/`.
- Zero runtime third-party dependencies. Use `node:` built-ins (`node:sqlite`, `node:http`, `node:test`, `node:fs`, ...).
- Dev dependencies stay limited to `typescript`, `@types/node`, `@deepseek-ai/schemastery` (the DSH plugin's optional Config loader), and `dependency-cruiser` (architecture check). Adding a runtime dependency or a build step needs an ADR first.
- ESM only (`"type": "module"`). Do not add CommonJS files.

### TypeScript

- `npm run typecheck` must pass. The config is strict, including `noUncheckedIndexedAccess`, `noImplicitOverride`, `verbatimModuleSyntax`, and `erasableSyntaxOnly`.
- Import local files with the `.ts` suffix (e.g. `./time.ts`); mark type-only imports with `import type` or the inline `type` modifier.
- No `enum`, `namespace`, or constructor parameter properties: `erasableSyntaxOnly` forbids them.
- Prefer discriminated unions and explicit result objects (`{ ok: false, code, message }`) over boolean flags at service boundaries, matching the existing code.
- Comments are in Chinese and explain why/constraints, not what the next line does. Match the surrounding density; do not add narration.
- No formatter or general-purpose linter is configured; `dependency-cruiser` enforces architecture rules only. Match the existing file style (2-space indent, single quotes, semicolons) and do not reformat unrelated lines.

### Architecture boundaries

Read `docs/architecture.md` before changing module structure. The short version:

- `src/store/` — SQLite connection, migrations, assignment CRUD, kv. May depend on core only.
- `src/sources/chaoxing/` — Chaoxing login, session, HTTP, HTML parsing, sync/poller. May depend on store and core; must not depend on assignments or web.
- `src/assignments/` — question fetching, answer validation, draft/submit orchestration, concurrency locks. May depend on sources, store, and core; must not depend on web.
- `src/web/` — routing, request validation, and serialization only. May depend on assignments, store, and core; must not import sources directly.
- `src/*.ts` (domain, questions, answer-format, time, auth, config, settings, logger) — core; must not depend on the layer directories.
- `src/main.ts` and `src/chaoxing-runtime.ts` — composition roots; may depend on everything.
- `dsh-plugin/` — talks to qtaskdo over HTTP only; must not import `src/`.
- Put each new Chaoxing endpoint in a focused module with its own test; do not grow one god client.
- Enforce the graph with `npm run arch` (`.dependency-cruiser.cjs`), not by convention alone.

### Product invariants

Do not change these without a new or amended ADR; if a change contradicts one, say so explicitly.

- **No built-in AI** (ADR 0010). qtaskdo holds no model keys and generates no answers; answers come from an external agent or a human.
- **Question fetch is read-only** (ADR 0004/0006). Reading questions must not write to Chaoxing.
- **Draft by default, submit by hand** (ADR 0005/0007). Automated paths stop at `tempSave=true`; formal submit (`pyFlag=3`) requires explicit human confirmation and is never automatic.
- **Single source** (ADR 0008/0009). qtaskdo is the agent↔Chaoxing communication layer, not a general task manager. Do not add other inboxes or sources without an ADR.
- Sync must not reopen a user's `done`/`dismissed` decision; update content, not user state.

### Configuration, credentials, data

- Add new environment variables in `src/config.ts` with validation, and document them in `.env.example` and the README table.
- Credential priority is `.env` > panel `data/settings.json`. Never log a password, cookie, or token; never return one from the API (`maskUsername` exists for this).
- `data/` (SQLite, `settings.json`, logs) is gitignored. Do not commit it or any real credential.
- Keep the startup refusal: a non-loopback `HTTP_HOST` must have `HTTP_PASSWORD`; the default bind is `127.0.0.1`.
- Keep settings writes atomic (temp file + rename) and permission-restricted.
- Do not add CORS. Browser access from DSH goes through the plugin's same-origin proxy.

### Tests and verification

- `npm test` runs `node --test`. Colocate unit tests as `src/**/*.test.ts`; end-to-end tests live in `tests/`.
- Add a test at the layer that owns the behavior. Prefer local fake endpoints (`CHAOXING_BASE_URL`, `CHAOXING_LOGIN_BASE_URL`) over mocking internals; tests must not call real Chaoxing.
- Tests must not touch real `data/` or port 8787. Use a temp dir, `DATA_DIR=:memory:`, or port 0 where the code supports it.
- Before finishing: `npm run check` (typecheck + dependency rules + tests + embedded runtime parity). For plugin changes also `cd dsh-plugin && npm test`.
- After each application or plugin update, take responsibility for getting the change ready to test: restart/reload the affected service or run the affected flow yourself. Check the loaded version; do not hand the user an untested change with only a restart command. For DSH, follow the [manual acceptance checklist](docs/dsh/qtaskdo-review.md#更新后的手动验收).
- For UI work, verify in the running app in light and dark themes. If visual verification was not possible, say so; syntax checks alone are not evidence.
- After changing `src/` or `public/`, regenerate the embedded runtime: `cd dsh-plugin && npm run prepare-runtime`, then commit `dsh-plugin/runtime/`.

### DSH plugin

- Follow the [DSH plugin development standards](docs/dsh/plugin-standards.md) and the verification gates above.
- Keep the three pieces separate: Host (`index.js` composition root + `host/`), Client (`client.js`), and the sidecar (`runtime/`). Host/Client call qtaskdo over HTTP; they do not import `src/`.
- **Never add an agent submit tool.** In the plugin, submit is reachable only through the UI proxy, which requires `x-qtaskdo-ui: 1`, and the sidecar still requires `confirm: true` plus the in-panel confirmation.
- Keep data outside the package (`DSH_HOME/storages/qtaskdo`) and keep the `.git` marker in the homework directory. Do not point `homeworkDir` at the qtaskdo source tree; its `AGENTS.md` would turn the homework agent into a repo maintainer.
- Install from a packed tarball (`npm pack`), not a local directory link. `files` does not filter a linked directory, and local links break dependency resolution and other machines.
- Keep every default working on a clean machine: no absolute paths in `cordis.patch.yml`, and fall back to the host Electron runtime when system Node is absent.

### Docs, ADRs, commits

- Architecture and product decisions go to `docs/adr/NNNN-*.md`: one decision per file, with context, decision, and consequences.
- `docs/architecture.md` is the layer/module map; update it when a boundary or module responsibility changes.
- `README.md` is user-facing; `docs/handoff.md` is the current-state handoff; `docs/research/YYYY-MM-DD-*.md` is dated research; `docs/agents/` holds operational agent docs. Put a new document in its intended category.
- Use the commit style already in history: `type(scope): summary`, e.g. `fix(plugin): ...`, `docs(plugin): ...`, `feat(plugin): ...`. Keep the subject imperative and short; put the why in the body.
- Do not commit generated or local artifacts: `data/`, `.env*` (except `.env.example`), logs, `ui-*.png`, `dsh-plugin/homework/`.

## Commands

| Task | Command |
|---|---|
| Run the app | `npm start` |
| Typecheck | `npm run typecheck` |
| Dependency rules | `npm run arch` |
| Full check (typecheck + arch + tests + runtime parity) | `npm run check` |
| Unit/e2e tests | `npm test` |
| Plugin tests | `cd dsh-plugin && npm test` |
| Rebuild embedded runtime | `cd dsh-plugin && npm run prepare-runtime` |
| Pack the plugin | `cd dsh-plugin && npm pack` |
