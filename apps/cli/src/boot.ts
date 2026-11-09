/**
 * Boot: profile resolution, bundle expansion, layer composition, and Cordis
 * loader startup.
 *
 * This module owns the composition seam only. The executable behavior lives in
 * `bin.ts`; this module exists so the CLI has one place that turns a profile
 * name into the final plugin entry list and hands it to the loader.
 *
 * The boot layer is deliberately thin. It knows about package manifests and
 * YAML patches, not about sessions, tools, or models.
 *
 * Planned API:
 * - `resolveProfile(name, options) -> ResolvedProfile`
 * - `composeEntries(profile, overlays) -> Entry[]`
 * - `bootProfile(name, options) -> Promise<Context>`
 *
 * TODO(phase-2):
 * - locate a profile package by name and validate its `dsh.profile` field
 * - expand each bundle's `dsh.bundle.patch` into an ordered, deduplicated list
 * - apply patch layers (bundle → profile → home → --patch): `insert` appends,
 *   `{ id, ...fields }` replaces the addressed row, last write wins, no deep
 *   merge, and inserted rows are indexed immediately
 * - hand the final entry list to `@cordisjs/plugin-loader` + `@cordisjs/plugin-include`
 * - support `--dump-config` without booting plugins
 * - forward cancellation and shutdown to the agent
 */
export {}
