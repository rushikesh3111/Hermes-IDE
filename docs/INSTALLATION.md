# Installing Hermes-IDE

This guide covers installing **Hermes-IDE** on **Linux**, **Windows**, and **macOS**, plus optional setup for **Connected Agent Mode**.

---

## Linux

### Option A: Debian / Ubuntu (`.deb`)
1. Download `Hermes-IDE-linux-amd64.deb` from GitHub Releases (or build locally to `../Hermes-IDE-linux-amd64.deb`).
2. Install the package:
   ```bash
   sudo dpkg -i Hermes-IDE-linux-amd64.deb
   sudo apt-get install -f   # Only needed if any shared dependencies are missing
   ```
3. Launch from your desktop application menu (**Hermes IDE**) or from the terminal:
   ```bash
   hermes-ide
   ```

**Installed paths:**
- Application files: `/usr/share/hermes-ide/`
- CLI binary symlink: `/usr/bin/hermes-ide`
- Desktop entry: `/usr/share/applications/hermes-ide.desktop`
- Icon: `/usr/share/pixmaps/hermes-ide.png`

### Option B: Fedora / RHEL / openSUSE (`.rpm`)
1. Download `Hermes-IDE-linux-x64.rpm` from GitHub Releases.
2. Install with `rpm` or `dnf`:
   ```bash
   sudo dnf install ./Hermes-IDE-linux-x64.rpm
   ```
3. Launch with `hermes-ide`.

### Option C: Portable Archive (`.tar.gz`)
1. Download `Hermes-IDE-linux-x64.tar.gz`.
2. Extract and run:
   ```bash
   mkdir -p ~/apps/hermes-ide
   tar -xzf Hermes-IDE-linux-x64.tar.gz -C ~/apps/hermes-ide --strip-components=1
   ~/apps/hermes-ide/hermes-ide
   ```

> **Note (Linux Keyring):** If your desktop environment does not have an unlocked Secret Service keyring (or in headless/SSH X11 sessions), launch with `--password-store=basic`.

---

## Windows

### Option A: Windows User Installer (`.exe`)
1. Download `Hermes-IDE-win32-x64-setup.exe` from GitHub Releases.
2. Double-click the `.exe` installer and follow the setup wizard.
3. Launch **Hermes IDE** from the Start Menu or Desktop shortcut, or run `hermes-ide` from PowerShell/CMD if added to `PATH`.

### Option B: Portable Archive (`.zip`)
1. Download `Hermes-IDE-win32-x64.zip` from GitHub Releases.
2. Extract the archive to a folder such as `C:\Tools\Hermes-IDE\`.
3. Run `Hermes IDE.exe`.

---

## macOS

### Option A: Disk Image (`.dmg`)
1. Download the `.dmg` matching your Mac architecture from GitHub Releases:
   - Apple Silicon (M1/M2/M3/M4): `Hermes-IDE-darwin-arm64.dmg`
   - Intel: `Hermes-IDE-darwin-x64.dmg`
2. Open the `.dmg` file and drag **Hermes IDE.app** into your **Applications** folder.
3. Launch **Hermes IDE** from Spotlight or Applications.

### Option B: Portable Archive (`.zip`)
1. Download `Hermes-IDE-darwin-arm64.zip` or `Hermes-IDE-darwin-x64.zip`.
2. Unzip and move **Hermes IDE.app** to `/Applications`.

> **Gatekeeper Note:** If macOS warns that the app is from an unidentified developer on an unsigned release build, right-click **Hermes IDE.app** → **Open**, or run:
> ```bash
> xattr -dr com.apple.quarantine "/Applications/Hermes IDE.app"
> ```

---

## Optional: Connecting Hermes Agent Backend

Hermes-IDE works immediately in **Standalone Mode** without any extra installation. To enable **Connected Agent Mode** with full autonomous agent execution:

1. Ensure the `hermes` CLI is installed and on your `PATH`.
2. Run the setup script from the repository (or copy `scripts/setup-hermes-backend.sh` to your backend machine):
   ```bash
   ./scripts/setup-hermes-backend.sh
   ```
3. In **Hermes-IDE**, click **Hermes** in the bottom-right status bar and enter your gateway URL (e.g., `ws://127.0.0.1:9119/api/ws`) and credentials (`username:password`).

See [HERMES_AGENT.md](HERMES_AGENT.md) for local and remote/LAN setup details.

