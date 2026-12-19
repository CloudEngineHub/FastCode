# Releasing

The packages users install are `@tokenwise/pi`, `@tokenwise/dsh`,
`@tokenwise/opencode` and `@tokenwise/cli`. Each is one self-contained bundle (`scripts/bundle.mjs`) with
no runtime dependencies, plus the MIT `LICENSE`, copied at build time. The library
packages (`@tokenwise/core`, `protocol`, `store`, `mechanisms`) are published
for people who build their own adapters; the plugins do not depend on them.

## Once

- Create the `tokenwise` organization on npm (the `@tokenwise` scope belongs to someone else) and
  enable two-factor publishing.
- Create the GitHub repository the manifests point at
  (`github.com/HKUDS/TokenWise`), or update `repository`/`homepage` in
  every `package.json`.

## Every release

1. Set the same version in every `package.json` and in
   `packages/cli/src/doctor.ts` (`VERSION`; a test checks they agree), and add
   the release to `CHANGELOG.md`.
2. Verify:

   ```sh
   pnpm install --frozen-lockfile
   pnpm check
   pnpm e2e                      # Local defaults, including DSH 0.2
   ```

   See [the E2E guide](../e2e/README.md) for the additional DSH 0.3 run on Node.js 24.
   Keep the defaults in `e2e/lib/hosts.mjs` compatible with the Node.js version
   in `.github/workflows/e2e.yml`. Widen
   the `@deepseek-ai/dsh-tools` peer range in `adapters/dsh/package.json` only
   after the suite passes on it (DeepSeek Harness refuses to install a plugin
   whose `@deepseek-ai/dsh*` peer range excludes the running version).
3. Inspect what will be published:

   ```sh
   for dir in adapters/pi adapters/dsh adapters/opencode packages/cli; do (cd $dir && npm pack --dry-run); done
   ```

4. Publish (pnpm rewrites `workspace:` ranges):

   ```sh
   pnpm -r publish --access public
   ```

5. Tag `vX.Y.Z`, push the tag, and create the GitHub release from the
   changelog entry.
6. Smoke-test the published packages on a clean machine or account:

   ```sh
   pi install npm:@tokenwise/pi
   dsh plugin --profile web add -w @tokenwise/dsh    # or Plugins → Add plugin
   npm install -g @tokenwise/cli && tokenwise doctor
   ```

   The Codex, Claude Code, CodeBuddy and Grok plugins are installed from the
   repository as a marketplace (they run `tokenwise hook <host>`); check each with its
   `plugin validate` command (`claude plugin validate .`, `codebuddy plugin
   validate .`, `grok plugin validate adapters/grok`).

The `pi-package` keyword lists `@tokenwise/pi` in the pi package gallery; the
`dsh-plugin` keyword marks `@tokenwise/dsh` for DeepSeek Harness users.
