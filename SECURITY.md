# Security Policy

## Supported Versions

Security fixes are provided for the latest minor release of **Levity**.

| Version | Supported |
| ------- | --------- |
| 0.5.x   | Yes       |
| < 0.5.0 | No        |

## Security Model & Boundaries

- **Zero telemetry**: Levity does not collect analytics, send prompts to third-party servers, or phone home.
- **Process execution**: Levity launches `agy` directly using `execFile`/`spawn` (never unsanitized shell interpolation) and validates PIDs before stopping the local Remote Control daemon.
- **File access & webviews**: Webview requests are validated against allowed workspace/config/brain roots (`insideRoot`, session ID allowlists), `https://`-only external links, UNC/SMB path blocking, and strict Content Security Policies (including SHA-256 script hashes in standalone HTML Swarm Replay exports).
- **MCP secrets**: Levity masks `--header` and `--env` values in OutputChannel logs and warns before writing credentials into workspace-scoped `.agents/agents/*.md` files.

## Reporting a Vulnerability

Please **do not** report security vulnerabilities through public GitHub issues.

Instead, report them privately via GitHub Security Advisories:
- Open the repository's **Security → Advisories → Report a vulnerability** page on [GitHub](https://github.com/YoutscheenDerEchte/levity/security/advisories/new).

Include reproduction steps, affected Levity / `agy` / VS Code / OS versions, and any suggested fix. We aim to acknowledge reports within 48 hours.
