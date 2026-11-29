# Release Management & GitHub Actions

Hermes-IDE automates cross-platform builds and GitHub Release publishing using `.github/workflows/release-hermes-ide.yml`.

---

## Workflow Triggers

The **Release Hermes-IDE** workflow (`.github/workflows/release-hermes-ide.yml`) triggers on:
1. **GitHub Release Published:** `release: types: [published]`
2. **Version Tag Push:** `push: tags: ['v*']` (e.g., `v1.149.0`)
3. **Manual Dispatch:** `workflow_dispatch` with an optional `tag` input (creates/updates a release for that tag).

---

## Build Matrix & Published Assets

```mermaid
flowchart TD
    Trigger["Tag Push (v*) / Release / Manual Dispatch"]
    Trigger --> Linux["ubuntu-24.04\n(x64)"]
    Trigger --> Win["windows-latest\n(x64)"]
    Trigger --> MacArm["macos-latest\n(arm64)"]
    Trigger --> MacX64["macos-latest\n(x64)"]

    Linux --> LOut["Hermes-IDE-linux-amd64.deb\nHermes-IDE-linux-x64.rpm\nHermes-IDE-linux-x64.tar.gz"]
    Win --> WOut["Hermes-IDE-win32-x64-setup.exe\nHermes-IDE-win32-x64.zip"]
    MacArm --> MAOut["Hermes-IDE-darwin-arm64.dmg\nHermes-IDE-darwin-arm64.zip"]
    MacX64 --> MXOut["Hermes-IDE-darwin-x64.dmg\nHermes-IDE-darwin-x64.zip"]

    LOut --> Pub["publish job\nsoftprops/action-gh-release@v2"]
    WOut --> Pub
    MAOut --> Pub
    MXOut --> Pub
```

### Job Details
- **`build-linux` (`ubuntu-24.04`):**
  - Installs system dependencies (`libx11-dev`, `libxkbfile-dev`, `libsecret-1-dev`, `libkrb5-dev`, `rpm`, `fakeroot`, `dpkg`).
  - Runs `hermes-linux-x64-min`, `hermes-linux-x64-prepare-deb`, `hermes-linux-x64-build-deb`, `hermes-linux-x64-prepare-rpm`, `hermes-linux-x64-build-rpm` with `GITHUB_TOKEN: ${{ secrets.GITHUB_TOKEN }}`.
  - Produces `.deb`, `.rpm`, and `.tar.gz`.
- **`build-windows` (`windows-latest`):**
  - Runs `hermes-win32-x64-min` and `hermes-win32-x64-user-setup`.
  - Produces the Inno Setup `.exe` installer and portable `.zip`.
- **`build-macos` (`macos-latest`, matrix `[arm64, x64]`):**
  - Runs `hermes-darwin-<arch>-min`, packages `Hermes IDE.app` into a `.dmg` via `hdiutil`, and zips the `.app` bundle.
- **`publish`:**
  - Downloads all artifacts from the three OS jobs and attaches them to the GitHub Release via `softprops/action-gh-release@v2` (`permissions: contents: write`).

---

## Creating a New Release

1. Update `"version"` in `package.json` if cutting a new version.
2. Commit and push to `main`:
   ```bash
   git add -A
   git commit -m "chore: prepare release v1.149.0"
   git push origin main
   ```
3. Create and push a version tag:
   ```bash
   git tag v1.149.0
   git push origin v1.149.0
   ```
4. Monitor the **Release Hermes-IDE** workflow in the repository's **Actions** tab. Once complete, all Linux, Windows, and macOS installers appear on the GitHub **Releases** page.

