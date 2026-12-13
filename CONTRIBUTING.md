# Contributing to VOD Editor Studio

Thank you for contributing to **VOD Editor Studio**.

## Development Setup

1. Install **Node.js 20+** and **FFmpeg / FFprobe** on your `PATH`.
2. Install dependencies:
   ```bash
   npm install
   ```
3. Run the automated test suite before opening a PR:
   ```bash
   npm test
   ```

## Guidelines

- Keep the local-first & BYOK philosophy intact: every core workflow must work offline/locally without mandatory paid cloud accounts.
- Use ESM (`import`/`export`), small focused modules, and avoid adding unnecessary runtime dependencies.
- Add or update `node:test` coverage under `tests/` for any engine or API changes.
- Verify real FFmpeg rendering and Windows/Linux path compatibility (e.g., relative `.ass` paths with `cwd: outDir`).
