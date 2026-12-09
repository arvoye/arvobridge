# Contributing to ArvoBridge

ArvoBridge is maintained around daily use. Bug reports, feedback and focused pull requests are welcome. For a deployment issue, include the OS, agent, MCP client, transport and authentication path, along with the smallest sequence that reproduces the problem.

## Before Opening a Pull Request

1. Keep changes focused. Preserve loopback binding for the daemon, authentication at the gateway, and credential isolation for child agents.
2. Run the local verification checks and make sure they pass:

```bash
npm run check
npm test
npm run smoke
```

3. Never include real tokens, personal domains, private paths, or session IDs in tests, fixtures, or documentation.

## Rebuild the embedded preview

The editable gallery lives in `src/ui/workbench-preview/`. The gateway serves the prebuilt `src/gateway/preview-app.html`. Install the build tools into a separate directory when editing the gallery.

```sh
npm ci
npm install --prefix .preview-build --no-save esbuild@0.28.2 @modelcontextprotocol/ext-apps@2.0.4 @modelcontextprotocol/client@2.4.0 @modelcontextprotocol/core@2.4.0 pkce-challenge@5.0.2 zod@4.6.7
node scripts/build-workbench-preview-ui.mjs
```

## License

The project and contributions are licensed under [AGPL-3.0-only](./LICENSE). The [third-party notices](./THIRD_PARTY_NOTICES.md) list the bundled packages and their original license terms.
