# Phase 1 Dependency Security Review

## Summary

The current npm workspace lockfile installs four high-severity audit findings:
two underlying advisories and two aggregate findings for Prisma's configuration
and CLI packages. The findings remain in both `npm audit --json` and
`npm audit --omit=dev --json`.

The Prisma CLI is declared as a development dependency in
`apps/server/package.json`, but the production `@prisma/client@6.19.3`
package declares an optional peer dependency on `prisma@*`. The workspace lock
resolves that peer to `prisma@6.19.3`. In the lockfile, Prisma and its affected
transitive packages are marked `devOptional`, so npm does not omit them as
development-only dependencies when installing this workspace for production.

This was verified by running `npm ci --omit=dev` in a temporary copy of the
full workspace manifests and lockfile. The resulting dependency tree contained
`prisma`, `@prisma/config`, `deepmerge-ts`, and `effect`. Adding `--omit=peer`
did not change that result. A standalone install of `@prisma/client` without
the ReState workspace lock did not install the optional peer; that isolated
result does not describe the current full-workspace production install.

## Findings

| Package | Installed version | Advisory and affected range | Dependency path | Production exposure |
|---|---:|---|---|---|
| `deepmerge-ts` | 7.1.5 | [GHSA-ggr8-5vv4-36mx](https://github.com/advisories/GHSA-ggr8-5vv4-36mx), `<8.0.0`; stack exhaustion while merging recursive object graphs | `@restate/server` → `@prisma/client@6.19.3` (optional peer) → `prisma@6.19.3` → `@prisma/config@6.19.3` → `deepmerge-ts` | Present in the production install produced from the workspace lock |
| `effect` | 3.21.0 | [GHSA-7589-6fvf-x4pw](https://github.com/advisories/GHSA-7589-6fvf-x4pw), `<=3.22.0`; ReDoS in `Schema.TemplateLiteral` compiled regex | `@restate/server` → `@prisma/client@6.19.3` (optional peer) → `prisma@6.19.3` → `@prisma/config@6.19.3` → `effect` | Present in the production install produced from the workspace lock |
| `@prisma/config` | 6.19.3 | Aggregate audit finding via the two advisories above | `prisma@6.19.3` → `@prisma/config@6.19.3` | Present in the production install produced from the workspace lock |
| `prisma` | 6.19.3 | Aggregate audit finding via `@prisma/config` | Optional peer of production `@prisma/client@6.19.3`; also a direct development dependency of `@restate/server` | Present in the production install produced from the workspace lock |

The two underlying advisories affect dependencies used by Prisma's CLI/config
chain. No application request-path use of `deepmerge-ts` or `effect` was
identified. Their presence in the production dependency tree nevertheless
increases the shipped dependency surface; do not treat these findings as
development-only for deployment approval.

## Fix availability and mitigation

- The advisory ranges list `deepmerge-ts` 8.0.0+ and `effect` 3.22.1+ as
  patched. Prisma 6.19.3 resolves `deepmerge-ts@7.1.5` and `effect@3.21.0`.
- npm reports Prisma 7.10.1 as the automated fix, which is a breaking major
  upgrade. Prisma 7 changes client generation/import configuration, moves the
  datasource URL into Prisma config, and requires a driver adapter for
  PostgreSQL. It was not applied or treated as a safe drop-in update.
- No npm override was applied. Compatibility of forcing the patched
  `deepmerge-ts` major version under Prisma 6 has not been established.
- `npm ci --omit=dev` alone is not a mitigation for this workspace. The
  production package layout needs a separate, verified runtime packaging
  strategy that excludes the CLI peer while preserving the Prisma Client
  generated during the build. Until that is implemented and tested, assume
  these packages are shipped in production.
- Reassess on a Prisma 6 patch release or after a separately reviewed Prisma 7
  migration. Do not use `npm audit fix --force` to clear the findings.

## Verification

Both `npm audit --omit=dev --json` and `npm audit --json` reported four high
findings: `deepmerge-ts`, `effect`, `@prisma/config`, and `prisma`. The
production-only workspace install probe confirmed that all four packages were
physically present. No application code or dependency versions were changed
for this investigation.
