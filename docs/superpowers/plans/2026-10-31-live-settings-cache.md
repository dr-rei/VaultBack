# Live monitoring, grouped Settings and cache policy

**Goal:** Fix the confirmed live UI defects and reduce idle REST traffic; organize Settings into URL-addressable groups; configure safe origin caching and copyable Cloudflare rules without tokens or remote changes.

**Scope:** Preserve existing forms, save handlers, roles, backup formats and runtime data. Do not deploy or release. Preserve unrelated AGENTS.md, Claude, GitNexus and Serena files.

**Architecture:** A live observation module consumes SSE evidence and coalesces only necessary view-specific requests. A Settings workspace module owns group placement and selection while preserving DOM nodes and unsaved inputs. An asset cache policy module owns content identity, cache eligibility and origin headers; Cloudflare instructions are a read-only adapter.

## Work

- [x] Reproduce Sessions navigation and responsive sidebar defects with focused handler tests; repair the original call sites.
- [x] Register periodic process evidence, suppress unchanged non-process snapshots, consume execution/notification evidence and restrict refreshes to relevant views. Test reconnect, stale responses, role revocation, filtered lists and idle request behavior.
- [x] Group Settings into General, Notifications, Execution, Cache, Maintenance, Access and Audit. Preserve form values and handlers across section navigation and browser history; lazy-load expensive checks only in their group.
- [x] Serve exact content-hashed allowlisted assets with configurable browser/edge TTLs. Keep HTML, unversioned assets, APIs, authentication, SSE, downloads and exports uncached. Add administrator-only cache settings and copyable Cloudflare rules; no credentials or remote configuration.
- [x] Verify exact asset allowlisting, unknown hashes, protected headers, administrator authorization and CSRF; verify Settings deep links, grouped navigation and mobile theme behavior.
- [x] Run the full Jest suite, typecheck, build, frontend syntax checks and whitespace checks. Boot only a disposable local DATA_DIR and inspect light and dark themes at the available narrow viewport. Observe an idle request window; do not claim an unmeasured before/after performance gain.
- [x] Review the final diff and update operational/cache documentation with actual behavior and limitations.

## Skill and tooling

The user selected the three areas already, so the architecture report informs implementation without another selection gate. The named codebase-design/grilling Skill runner is unavailable; use the supplied glossary and the focused independent architecture review. Serena semantic navigation works. GitNexus graph queries fail to open the local read-only database; use source/reference inspection and tests rather than claiming graph impact is known. No index refresh is authorized or required.

## Verification notes

- `npm test`: 29 suites and 200 tests passed. Typecheck, build, frontend syntax checks and `git diff --check` passed.
- The local runtime used a new temporary data directory. Health, readiness, auth status, direct `/recovery`, cache headers and unknown-asset behavior responded as expected. The HTML references five hashed assets; each served as cacheable, while HTML/APIs/unknown hashes remained no-store.
- Both themes were inspected in the available narrow in-app viewport. A wide desktop screenshot and a controlled before/after network baseline were not available, so no user-facing performance gain is claimed.
- Cloudflare guidance is copyable only. No Cloudflare credentials, zone rules, production settings, release or deployment were changed.
