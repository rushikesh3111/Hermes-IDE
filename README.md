<p align="center">
  <img src="resources/branding/github/readme-banner.png" alt="Hermes IDE" width="100%" />
</p>

# Hermes-IDE

[![Release](https://img.shields.io/github/v/release/rushikesh3111/Hermes-IDE?label=Release&color=blue)](https://github.com/rushikesh3111/Hermes-IDE/releases)
[![License](https://img.shields.io/badge/License-Apache_2.0-green.svg)](LICENSE.txt)
[![Platforms](https://img.shields.io/badge/Platforms-Linux%20%7C%20Windows%20%7C%20macOS-lightgrey.svg)](https://github.com/rushikesh3111/Hermes-IDE/releases)
[![Build & Release](https://github.com/rushikesh3111/Hermes-IDE/actions/workflows/release-hermes-ide.yml/badge.svg)](https://github.com/rushikesh3111/Hermes-IDE/actions/workflows/release-hermes-ide.yml)

**Hermes-IDE** is an AI-native desktop code editor powered by **Hermes Agent** and an integrated multi-engine OpenAI-compatible model bridge. Built for autonomous coding, inline editing, and interactive terminal workflows, it works out of the box with built-in free models in **Standalone Mode** or connects to a local/remote Hermes Agent gateway in **Connected Agent Mode**.

### One-Click Downloads (`v1.0.0`)

[![Download for Windows](https://img.shields.io/badge/Download%20for%20Windows-x64%20Installer%20(.exe)-0078D6?style=for-the-badge&logo=windows&logoColor=white)](https://github.com/rushikesh3111/Hermes-IDE/releases/latest/download/Hermes-IDE-win32-x64-Setup.exe)
[![Download for Linux](https://img.shields.io/badge/Download%20for%20Linux-Debian%2FUbuntu%20(.deb)-FCC624?style=for-the-badge&logo=linux&logoColor=black)](https://github.com/rushikesh3111/Hermes-IDE/releases/latest/download/Hermes-IDE-linux-amd64.deb)
[![Download for macOS Apple Silicon](https://img.shields.io/badge/Download%20for%20macOS-Apple%20Silicon%20(.dmg)-000000?style=for-the-badge&logo=apple&logoColor=white)](https://github.com/rushikesh3111/Hermes-IDE/releases/latest/download/Hermes-IDE-darwin-arm64.dmg)
[![Download for macOS Intel](https://img.shields.io/badge/Download%20for%20macOS-Intel%20(.dmg)-555555?style=for-the-badge&logo=apple&logoColor=white)](https://github.com/rushikesh3111/Hermes-IDE/releases/latest/download/Hermes-IDE-darwin-x64.dmg)

---

## Key Features

- **Dual-Mode AI Coding**
  - **Standalone IDE Mode:** Stream directly from 26+ built-in free models via the local Hermes Model Bridge (`http://127.0.0.1:8083/v1`) without requiring any external backend.
  - **Connected Agent Mode:** Connect over WebSocket JSON-RPC 2.0 (`ws://<host>:9119/api/ws`) to **Hermes Agent** (`hermes serve`) for autonomous multi-step tool execution, reasoning streams, and workspace-aware sessions.
- **Multi-Engine Model Bridge:** Automatically aggregates and routes models across the `secondary` (default, local OpenCode runtime / Zen cloud) and `primary` (Kilo / OpenRouter) engines behind a unified OpenAI-compatible `/v1/models` and `/v1/chat/completions` API.
- **Cross-Platform Installers:** Automated release builds for **Linux** (`.deb`, `.rpm`, `.tar.gz`), **Windows** (`.exe` installer, `.zip`), and **macOS** (`.dmg`, `.zip` for Apple Silicon `arm64` and Intel `x64`).
- **OpenVSX Extension Ecosystem:** Pre-configured to use the OpenVSX registry (`https://open-vsx.org/vscode/gallery`) with `hermes-ide://` URL protocol handling.
- **Hermes-IDE Branding & Onboarding:** Custom `Hermes IDE` desktop branding, status bar indicator, and first-launch Welcome experience.

---

## Prerequisites

### End Users (Prebuilt Installers)
- **Linux:** x64 Debian/Ubuntu (`dpkg`/`apt`), RPM-based distro, or any glibc Linux for `.tar.gz`.
- **Windows:** Windows 10/11 (x64).
- **macOS:** macOS (Apple Silicon `arm64` or Intel `x64`).
- **Optional (for Connected Agent Mode):** `hermes` CLI installed and available on `PATH`.

### Developers (Building from Source)
- **Node.js:** `v24.x` (verified with `v24.22.3`)
- **Package Manager:** `pnpm` `12.16.0` (pinned via `packageManager` in `package.json`; `npm` and `yarn` are not supported)
- **Python 3:** Required by `scripts/setup-hermes-backend.sh` and native module builds
- **OS Build Tools:** C/C++ toolchain (`build-essential` on Linux, Xcode Command Line Tools on macOS, Visual Studio Build Tools on Windows)

---

## Installation

Click any link below to download directly, view [all releases](https://github.com/rushikesh3111/Hermes-IDE/releases), or see [docs/INSTALLATION.md](docs/INSTALLATION.md) for full platform-specific instructions:

| OS | Package / Installer | Direct 1-Click Download | Install Command / Action |
|---|---|---|---|
| **Windows (Installer)** | `Hermes-IDE-win32-x64-Setup.exe` | [Download `.exe`](https://github.com/rushikesh3111/Hermes-IDE/releases/latest/download/Hermes-IDE-win32-x64-Setup.exe) | Run installer wizard |
| **Windows (Portable)** | `Hermes-IDE-win32-x64.zip` | [Download `.zip`](https://github.com/rushikesh3111/Hermes-IDE/releases/latest/download/Hermes-IDE-win32-x64.zip) | Extract and run `Hermes IDE.exe` |
| **Linux (Debian/Ubuntu)** | `Hermes-IDE-linux-amd64.deb` | [Download `.deb`](https://github.com/rushikesh3111/Hermes-IDE/releases/latest/download/Hermes-IDE-linux-amd64.deb) | `sudo dpkg -i Hermes-IDE-linux-amd64.deb` |
| **Linux (Portable)** | `Hermes-IDE-linux-x64.tar.gz` | [Download `.tar.gz`](https://github.com/rushikesh3111/Hermes-IDE/releases/latest/download/Hermes-IDE-linux-x64.tar.gz) | Extract and run `./hermes-ide` |
| **macOS (Apple Silicon)** | `Hermes-IDE-darwin-arm64.dmg` / `.zip` | [Download `.dmg`](https://github.com/rushikesh3111/Hermes-IDE/releases/latest/download/Hermes-IDE-darwin-arm64.dmg) · [`.zip`](https://github.com/rushikesh3111/Hermes-IDE/releases/latest/download/Hermes-IDE-darwin-arm64.zip) | Open `.dmg` and drag **Hermes IDE.app** to Applications |
| **macOS (Intel)** | `Hermes-IDE-darwin-x64.dmg` / `.zip` | [Download `.dmg`](https://github.com/rushikesh3111/Hermes-IDE/releases/latest/download/Hermes-IDE-darwin-x64.dmg) · [`.zip`](https://github.com/rushikesh3111/Hermes-IDE/releases/latest/download/Hermes-IDE-darwin-x64.zip) | Open `.dmg` and drag **Hermes IDE.app** to Applications |

---

## Quick Start

### 1. Launch in Standalone Mode
Open **Hermes-IDE** from your application menu or terminal:

```bash
hermes-ide --password-store=basic
```

Open the **Chat** panel (`Ctrl+Alt+I` / `Cmd+Alt+I`), select any free model from the Hermes model picker, and start coding immediately.

### 2. Connect to Hermes Agent (Optional)
Run the automated backend setup script on the machine hosting `hermes`:

```bash
./scripts/setup-hermes-backend.sh
```

Then in **Hermes-IDE**, click **Hermes** in the bottom-right status bar (or **Connect to Hermes** in Chat) and enter:
- **URL:** `ws://127.0.0.1:9119/api/ws` (or `ws://<LAN_IP>:9119/api/ws`)
- **Auth:** `username:password` (e.g., `admin:admin`) or leave blank on `127.0.0.1` without `basic_auth`.

---

## Documentation Index

| Document | Description |
|---|---|
| [Architecture](docs/ARCHITECTURE.md) | Process model, Electron main/renderer IPC, model bridge, and gateway protocol |
| [Installation](docs/INSTALLATION.md) | Platform installation steps for Linux, Windows, and macOS |
| [Configuration](docs/CONFIGURATION.md) | Settings (`hermes.*`), `product.json`, environment variables, and backend YAML |
| [Hermes Agent](docs/HERMES_AGENT.md) | Agent lifecycle, JSON-RPC 2.0 WebSocket protocol, authentication, and modes |
| [Models](docs/MODELS.md) | Multi-engine adapters (`OpenCodeAdapter`, `KiloAdapter`), model routing, and API |
| [Development](docs/DEVELOPMENT.md) | Local dev setup, running from source, testing, linting, and contributing |
| [Build](docs/BUILD.md) | Compiling, minifying, and packaging installers across platforms |
| [Scripts](docs/SCRIPTS.md) | Reference for all shell, Node, and `package.json` scripts |
| [Release](docs/RELEASE.md) | GitHub Actions release pipeline and automated multi-OS asset publishing |
| [Troubleshooting](docs/TROUBLESHOOTING.md) | Common build, connection, auth, and runtime issues with fixes |

---

## License

Licensed under the [Apache License 2.0](LICENSE.txt).
