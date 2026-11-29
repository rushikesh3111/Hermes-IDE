# Contributing to Hermes-IDE

Thank you for your interest in contributing to **Hermes-IDE**!

All development setup, architecture overview, coding standards, testing workflows, and pull request guidelines are documented in:

- [Development Guide](docs/DEVELOPMENT.md)
- [Architecture Overview](docs/ARCHITECTURE.md)
- [Build Guide](docs/BUILD.md)
- [Scripts Reference](docs/SCRIPTS.md)

## Quick Start for Contributors

1. Fork and clone the repository.
2. Install dependencies with `pnpm install` (requires Node.js 24+ and `pnpm` 12.16.0).
3. Run `pnpm run build-fast` and launch the development build with `./scripts/code.sh --password-store=basic`.
4. Run hygiene and lint checks (`pnpm run precommit`, `pnpm run oxlint`, `pnpm run stylelint`) before submitting a pull request.
