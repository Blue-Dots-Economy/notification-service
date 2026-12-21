---
paths:
  - "src/routes/**"
  - "src/plugins/**"
  - "src/lib/http/**"
  - "src/lib/utils/openapi.ts"
  - "openapi.json"
---

# Rule: API design

New and changed routes follow the shared API standard for every Blue Dots DPG: `docs/standards/api-standard.md` (a copy of the one in signals-dpg; change it there first). Existing routes adopt it as they change.

- **CI:** the `API standard` workflow lints `openapi.json` against `.spectral.yaml` and fails on findings your PR adds, then fails on breaking changes (oasdiff) against the base branch. Regenerate `openapi.json` with `pnpm spec:dump` (from `src/lib/utils/openapi.ts`) before pushing. An intended break is listed in `.oasdiff-ignore.txt` with its reason.
- **Add only on `/v1`.** Removing or renaming a field, parameter or route, or making an input required, is breaking: add the new shape beside the old one, and mark the old one deprecated.
- **Errors:** every error goes through `sendProblem` / `sendValidationProblem` (`src/lib/http/problem.ts`), including `authenticate` (`src/plugins/auth.ts`), `sendAdminError` and the central error and not-found handlers (`src/lib/http/standard.ts`). The body is RFC 9457 problem details (`application/problem+json`: `type`, `title`, `status`, `detail`, `code`, `request_id`, field errors in `errors[]` as JSON Pointers), with `error` and `message` kept beside them. **`error` keeps the value callers already match on** (it may be free text such as `Insufficient scope`); the upper-case machine code is `code`. A route's other fields (`required`, `kind`, `details`, `enqueued`, …) go in `extra`. Document error statuses with `errorBody(...)` in `openapi.ts`.
- **5xx bodies** never carry an internal message, recipient, variable value or secret.
- **Health:** `GET /health/live` and `GET /health/ready` answer the standard health body `{status, checks}` and nothing else; they are unauthenticated and pinned as `none` in `src/__tests__/route-scopes.test.ts`.
- **Request id / logs:** `X-Request-Id` is read only in `genReqId`; never touch the raw body (HMAC v2 signs its exact bytes). Never log credentials or recipients (`LOG_REDACT_PATHS`).
