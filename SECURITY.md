# Security Policy

## Supported versions

Only the latest released minor version (currently `v1.25.x`) receives security fixes.

## Reporting a vulnerability

Please report vulnerabilities through GitHub's private vulnerability reporting:
open the repository's **Security** tab and choose **Report a vulnerability** (Security Advisories).

Do not open a public issue for an unfixed vulnerability. Reports will be acknowledged and triaged as soon as possible.

Please include:

- affected version/commit, OS and Node version;
- a minimal reproduction and the actual impact (what a gate should have prevented);
- relevant logs/screenshots **with API keys, tokens, `.env` contents and real session transcripts removed**.

Do not include live credentials in a report. If a credential was exposed, rotate it first.

## Scope

- In scope: code in this repository, including permission/JIT/read-only gates, path and egress checks, secret redaction, MCP output handling, desktop token/server isolation, and dependency vulnerabilities that affect production dependencies.
- The security boundary is described in the README (`trusted local tool, not a sandbox`). Known documented limitations — prompt injection that does not bypass a documented gate, running untrusted tasks without a container/VM, or `permissionMode=bypass` — are not vulnerabilities by themselves. A bypass of a **documented hard gate** is in scope.
- Out of scope: attacks requiring a compromised local machine/account, public disclosure without prior notice, social engineering, or testing against systems you do not own.

## Safe harbor

Good-faith security research on your own installation is welcome. Do not access other users' data or systems, run denial-of-service against third-party services, or publish details before a fix/report is coordinated. We will not pursue action for research that follows this policy.
