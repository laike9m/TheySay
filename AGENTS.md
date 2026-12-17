# AGENTS.md

## Commands
- `npm run build:ui` — Rebuilds the React + Mantine UI bundle. **Must be run after modifying UI components or any core modules they import.**
- `npm start` — Builds the UI bundle and launches the Electron app.
- `npm test` / `npx playwright test` — Builds the UI bundle and runs Playwright Electron end-to-end tests.
- `npm run update:tickers` — Syncs `data/ticker-data.json` from official Nasdaq Trader symbol directories (`nasdaqlisted.txt` + `otherlisted.txt`) and NASDAQ Stock Screener, and reports high-cap skipped IPOs for manual `contextual` review (`--dry-run`, `--min-cap=<N>`, `--prune`).
- `npm run clean:dist` — Clears all build artifacts in `dist/`. (`dist:all` / `dist:all:quick` clear `dist/` automatically before building; individual `dist:*` commands automatically prune older-version files in `dist/`.)

## Conventions
- **Architecture & Specs**: Reference `docs/REQUIREMENTS.md` for architecture and feature specifications.
- **Bilingual i18n**: All user-facing strings must support both Chinese (`zh`) and English (`en`) localization.
- **Theme Compatibility**: All UI styles must support both dark and light themes.
- **Settings Persistence**: Any new user setting must be persisted and included in profile export/import as well as the restore-defaults flow.