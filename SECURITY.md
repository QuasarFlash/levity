# Security Policy

## Supported Versions

Security fixes are provided for the latest minor release of **Levity**.

| Version | Supported |
| ------- | --------- |
| 0.8.x   | Yes       |
| < 0.8.0 | No        |

## Security Model & Boundaries

- **Zero telemetry**: Levity does not collect analytics, send prompts to third-party servers, or phone home.
- **Process execution**: Levity launches `agy` directly using `execFile`/`spawn` (never unsanitized shell interpolation) and validates PIDs before stopping the local Remote Control daemon.
- **File access & webviews**: Webview requests are validated against allowed workspace/config/brain roots (`insideRoot`, session ID allowlists), `https://`-only external links, UNC/SMB path blocking, and strict Content Security Policies (including SHA-256 script hashes in standalone HTML Swarm Replay exports).
- **MCP secrets**: Levity masks `--header` and `--env` values in OutputChannel logs and warns before writing credentials into workspace-scoped `.agents/agents/*.md` files.
- **Gemini reserve key**: stored only in VS Code's secret storage, checked once against the Gemini API (key in a header, not in the URL), passed only in the environment of the reserve `agy` process and redacted from every log and error message. Commands that agy runs in the reserve can read it – the setup dialog says so.
- **Ask Gemini via the clipboard**: the package is built locally and never sent anywhere by Levity. `.env*`, keys, certificates, credential files, `.gitignore`d files and symlinks out of the workspace are never included; text that looks like a secret is redacted unless the user lifts each redaction. The clipboard is read only when the user clicks **Paste answer**. Answers are treated as untrusted: only relative paths inside the workspace (no `..`, absolute or UNC paths, `.git`, excluded files or symlinks out), the SEARCH text must match exactly once, every change is shown as a diff and applied only after confirmation, and commands in answers are never run. Levity never controls, reads or changes the Gemini page.

## Reporting a Vulnerability

Please **do not** report security vulnerabilities through public GitHub issues.

Instead, report them privately via GitHub Security Advisories:
- Open the repository's **Security → Advisories → Report a vulnerability** page on [GitHub](https://github.com/YoutscheenDerEchte/levity/security/advisories/new).

Include reproduction steps, affected Levity / `agy` / VS Code / OS versions, and any suggested fix. We aim to acknowledge reports within 48 hours.
