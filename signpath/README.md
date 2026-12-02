# SignPath artifact configurations

These XML files are imported into the SignPath project:

| File | Suggested slug | Purpose |
|---|---|---|
| `inner-binaries.xml` | `inner-binaries` | Signs `gitmanager-tauri.exe` and `gitcore.exe` before NSIS packaging |
| `nsis-installer.xml` | `nsis-installer` | Signs the final `GitManager-x64-setup.exe` installer |

The GitHub Actions workflow expects the slugs to be stored in:

- `SIGNPATH_INNER_ARTIFACT_CONFIGURATION_SLUG`
- `SIGNPATH_INSTALLER_ARTIFACT_CONFIGURATION_SLUG`

The inner binaries must be signed first. The Tauri bundler is then run with
`--no-binary-patching`, which keeps the signatures valid when the NSIS
installer embeds the app executable and the `gitcore.exe` resource.

See `docs/code-signing.md` for the complete SignPath setup and release flow.
