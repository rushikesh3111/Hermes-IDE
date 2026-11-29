# Build & Packaging Guide

This document covers compiling **Hermes-IDE** for production and generating installable binaries for **Linux**, **Windows**, and **macOS**.

---

## 1. Build System Overview

Hermes-IDE uses **Gulp** (`gulpfile.mjs` + `build/gulpfile.*.ts`) and **Node.js** (`--experimental-strip-types`) orchestrated via `package.json` scripts:

- `pnpm run build-fast` — Fast development transpile (`node build/next/build-fast.ts`)
- `pnpm run compile` — Full client + extension compilation (`compile-client` + `compile-hermes-agent`)
- `pnpm run gulp <task>` — Invokes Gulp with `--max-old-space-size=8192`

---

## 2. Cross-Platform Packaging Scripts

Convenience scripts are defined in `package.json`:

| Script | Command | Target |
|---|---|---|
| `package:linux` | `pnpm run gulp hermes-linux-x64-min && pnpm run gulp hermes-linux-x64-prepare-deb && pnpm run gulp hermes-linux-x64-build-deb` | Linux x64 minified app + `.deb` |
| `package:win32` | `pnpm run gulp hermes-win32-x64-min && pnpm run gulp hermes-win32-x64-user-setup` | Windows x64 minified app + `.exe` installer |
| `package:macos` | `pnpm run gulp hermes-darwin-arm64-min` | macOS arm64 `.app` bundle |

> **Cross-Platform Constraint:** Windows (`.exe` via Inno Setup) and macOS (`.app`/`.dmg` via `hdiutil`) installers must be built on their respective native OS runners (handled automatically by `.github/workflows/release-hermes-ide.yml`).

---

## 3. Linux Production Build

### Step 1: Build the Minified Application
```bash
pnpm run gulp hermes-linux-x64-min
```
This outputs the standalone production application to `../Hermes-IDE-linux-x64/` relative to the repository root, containing:
- `hermes-ide` (Electron main executable)
- `bin/hermes-ide` (CLI wrapper script)
- `chrome-sandbox`, `resources/`, `locales/`

Verify the binary:
```bash
../Hermes-IDE-linux-x64/bin/hermes-ide --version
```

### Step 2: Create Portable `.tar.gz`
```bash
tar -czf ../Hermes-IDE-linux-x64.tar.gz -C .. Hermes-IDE-linux-x64
```

### Step 3: Create `.deb` Package
Using the Gulp pipeline (requires `GITHUB_TOKEN` to avoid unauthenticated GitHub API rate limits when fetching `hermes-linux-build-agent` sysroots):
```bash
GITHUB_TOKEN=<your_token> pnpm run gulp hermes-linux-x64-prepare-deb
pnpm run gulp hermes-linux-x64-build-deb
```
Or package directly from `../Hermes-IDE-linux-x64` using `dpkg-deb` (used when building offline/without sysroot downloads):
```bash
STAGE=/tmp/hermes-deb-stage
rm -rf "$STAGE"
mkdir -p "$STAGE/DEBIAN" "$STAGE/usr/share/hermes-ide" "$STAGE/usr/bin" "$STAGE/usr/share/applications" "$STAGE/usr/share/pixmaps"
cp -a ../Hermes-IDE-linux-x64/. "$STAGE/usr/share/hermes-ide/"
chmod 4755 "$STAGE/usr/share/hermes-ide/chrome-sandbox"
ln -sf /usr/share/hermes-ide/bin/hermes-ide "$STAGE/usr/bin/hermes-ide"
cp resources/linux/code.png "$STAGE/usr/share/pixmaps/hermes-ide.png"
sed -e 's/@@NAME_LONG@@/Hermes IDE/g' \
    -e 's|@@EXEC@@|/usr/share/hermes-ide/hermes-ide|g' \
    -e 's/@@ICON@@/hermes-ide/g' \
    -e 's/@@DESKTOP_NAME@@/Hermes IDE/g' \
    -e 's/@@NAME@@/hermes-ide/g' \
    resources/linux/code.desktop > "$STAGE/usr/share/applications/hermes-ide.desktop"
cat > "$STAGE/DEBIAN/control" <<'EOF'
Package: hermes-ide
Version: 1.149.0
Section: devel
Priority: optional
Architecture: amd64
Maintainer: Hermes-IDE <dev@hermes-ide.local>
Description: Hermes-IDE — AI-Native Code Editor powered by Hermes Agent
EOF
dpkg-deb --build "$STAGE" ../Hermes-IDE-linux-amd64.deb
```

### Step 4: Create `.rpm` Package
Requires `rpmbuild` (e.g., on Fedora/RHEL or Ubuntu with `rpm` installed):
```bash
GITHUB_TOKEN=<your_token> pnpm run gulp hermes-linux-x64-prepare-rpm
pnpm run gulp hermes-linux-x64-build-rpm
```

---

## 4. Windows Production Build (on Windows)

```powershell
pnpm run gulp hermes-win32-x64-min
pnpm run gulp hermes-win32-x64-user-setup
```
Outputs the `.exe` Inno Setup installer in `.build/win32-x64/user-setup/` and the application directory in `../Hermes-IDE-win32-x64/`.

---

## 5. macOS Production Build (on macOS)

For Apple Silicon (`arm64`) or Intel (`x64`):
```bash
# Apple Silicon
pnpm run gulp hermes-darwin-arm64-min
hdiutil create -volname "Hermes IDE" -srcfolder "../Hermes-IDE-darwin-arm64/Hermes IDE.app" -ov -format UDZO ../Hermes-IDE-darwin-arm64.dmg

# Intel
pnpm run gulp hermes-darwin-x64-min
hdiutil create -volname "Hermes IDE" -srcfolder "../Hermes-IDE-darwin-x64/Hermes IDE.app" -ov -format UDZO ../Hermes-IDE-darwin-x64.dmg
```

