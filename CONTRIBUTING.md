# Contributing to Levity

Thanks for helping make **Levity** better!

## Development Setup

Requirements: **Node.js >= 20**, **VS Code >= 1.90**, and optionally the **Antigravity CLI (`agy`) >= 1.5.0**.

```sh
npm ci
npm run typecheck     # Type-checks src/, webview/, test/, and scripts/
npm run lint          # Runs static security and release hygiene checks
npm test              # Runs the Node unit & contract test suite
npm run build         # Builds host (esbuild) + webviews (Vite) + standalone replay bundle
```

## Useful Developer Scripts

- `npm run check:brain`: Verifies that your local `agy` version's `~/.gemini/antigravity-cli/brain/` layout still matches Levity's readers. Run this after updating `agy`!
- `npm run package`: Builds a `.vsix` package (`levity-<version>.vsix`). Do not commit `.vsix` files to the repository root.
- `npm run tour`: Opens an isolated VS Code window with the built `.vsix` and captures screenshots under `.tour/shots`.

## Localization (`l10n`)

Levity ships full UI translations in **4 languages**: English (`en`), German (`de`), Spanish (`es`), and Simplified Chinese (`zh-cn`).

- Host strings use `tr("...")` and live in `l10n/bundle.l10n.{de,es,zh-cn}.json`.
- Webview strings use `t("...")` and live in `l10n/webview/{de,es,zh-cn}.json`.
- Manifest strings live in `package.nls*.json`.
- `npm test` (`test/lang.test.ts`) automatically fails if any key or `{0}` placeholder is missing in any language.

## Pull Request Checklist

1. Run `npm run typecheck && npm run lint && npm test && npm run build`.
2. Add or update unit tests in `test/` for new behavior or bug fixes (always clean up temporary directories in `finally`).
3. Keep all 4 localization files in sync when adding user-facing strings.
4. Never commit secrets, personal paths, or `.vsix` binaries.
