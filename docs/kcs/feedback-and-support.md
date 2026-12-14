---
type: Runbook
title: Feedback and support
description: Find help, submit public feedback and preserve older installation reports.
---

# Feedback and support

In **Settings**, search for **report a problem** and press Enter. You can also open **App & Companion → Help & Support**. **Report a problem** opens the public add-on issue tracker for installation problems and product feedback. Share only the steps and details you choose. Remove passwords, tokens, private addresses and household details before posting. Use **GitHub Discussions** for questions and suggestions, and **Guides** for setup and usage. These links open in a new tab. [Support guide](../../SUPPORT.md).

For a suspected vulnerability, use **Report a security vulnerability privately** in the same card. [Security policy](../../SECURITY.md).

## Older installation reports

The Settings form and local queue have been removed. Older reports remain in the installation database. A verified Home Assistant administrator can take a cold App backup or use **Settings → Backups & Reset → Data Portability → Raw DB**. Treat both backups as private household data. The existing local API continues to enforce Home Assistant role and same-origin checks. [Backup and restore](home-assistant-backup-and-restore.md).

## Verification

Check that Settings search focuses Help without opening GitHub. Verify that the report link contains no browser or installation data. Run the built browser check for Settings support links in `tests/e2e/feedback-ingress.spec.ts`. Check that the GitHub buttons appear once for members and administrators on narrow screens. The existing API tests in that spec and `tests/e2e/feedback.spec.ts` verify access to existing records independently of Settings.
