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

## Dev Process Management (tmux)
- The locally running Electron app is managed in tmux session `theysay` (working directory: `/Users/yaoz/Dev/TheySay`, start command: `npm start`).
- **When to restart**: After finishing changes that affect the running app (e.g., `main.js`, `renderer.js`, `index.html`, `styles.css`, `src/`, `data/`, `assets/`, or runtime dependencies in `package.json`) and verifying that `npm run build:ui` (and any relevant tests) pass. Do **not** restart for docs-only (`README.md`, `docs/`) or tests-only (`tests/`) changes.
- **Restart procedure**:
  1. Check whether the session exists: `tmux has-session -t theysay 2>/dev/null`. If it does not exist, do not create or start it unless the user explicitly asks.
  2. Check whether the app is currently running in the pane: `tmux display-message -p -t theysay '#{pane_current_command}'`. If the pane is idle at a shell prompt (`zsh`/`bash`), do not auto-start unless requested.
  3. Run `npm run build:ui` first before stopping the running app, so a broken build never interrupts the working instance.
  4. Gracefully stop the running instance with `tmux send-keys -t theysay C-c`, then poll until `#{pane_current_command}` returns to the shell (`zsh`/`bash`) and the running `TheySay.app` instance exits (never kill isolated Playwright test instances launched with `THEYSAY_USER_DATA_DIR`).
  5. Relaunch with `tmux send-keys -t theysay 'npm start' Enter`, wait ~3 seconds, and verify startup health with `tmux capture-pane -t theysay -p -S -40`.
