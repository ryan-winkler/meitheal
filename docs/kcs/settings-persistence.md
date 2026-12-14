---
type: Runbook
title: Save and restore rules and framework settings
description: Preserve household rules, finish pending edits, and recover from rejected saves or imports.
---
# Save and restore rules and framework settings

The per-type Rules & Lenses editor changes its displayed default rules. Tagged and custom rules remain intact. Rapid edits are saved in order; an edit made while another save is in flight is saved afterward. If a save committed but its response was lost, the next retry reloads the current default-rule IDs before replacing them; it does not append duplicate defaults. Opening an empty configuration does not create rules automatically. Apply a preset explicitly when defaults are wanted.

Preset changes, Restore Defaults, imports and individual framework resets wait for pending saves. Export and navigation also finish queued edits first. A rejected save keeps the visible edit and blocks an export or navigation that would silently omit it. Check the connection and permissions, then change the control again to retry. A framework load failure removes stale sliders and shows recovery guidance.

A failed framework slider save keeps its latest value marked as unsaved and offers **Retry save** beside the field. Exports, navigation and replacements stay blocked until that latest value receives a successful acknowledgement. A lost response remains uncertain even if the server accepted the write; Retry save safely submits the same partial field update. An older request cannot clear a newer field draft. If a configuration reload fails, unsaved fields stay available for retry; a reset or import does not report a completed editor refresh.

Rules export includes built-in framework configuration and custom definitions. Imports validate custom definitions and check whether each already exists before changing configuration. Rules and built-in overrides use one validated server transaction. Custom definitions then use their existing create/update endpoints. If a custom-definition write fails after the transaction, the error says which part was imported; the selected file remains available for retry. Review the resulting configuration before retrying. Invalid input and denied existence checks do not erase the prior rules.

Under **Settings → Backups & Reset → Data Portability**, use **Export Config** or **Import Config**. Settings imports report transport and application failures without reloading. Settings and Rules exports finish pending edits and download only a checked response. For YAML files, see [Import a framework from YAML](framework-yaml-import.md).

In **Rules & Lenses**, the framework wizard keeps edits to other fields and badges when you add or remove a row. Check the labels and badge thresholds in the preview before you save. If the save fails, the wizard keeps the draft and enables **Save** again.

In **People & Notifications**, wait for saved preferences before making changes. If they fail to load, use **Retry notification preferences**. If Home Assistant cannot list Companion devices, other preferences can still be saved and existing device selections are kept. Use **Retry device discovery** to edit those selections once Home Assistant is available.

In **Tasks & Boards**, feature switches show their saved values as soon as the page opens. If the app cannot confirm a change, the switch returns to its previous setting. Try the switch again after the error clears.

The license badge in **App & Companion** shows the result of offline key verification. If a configured key cannot be verified, check it in the Home Assistant App configuration and reopen Meitheal to check the badge again.

For verification, use a disposable authenticated ingress fixture. Hold a checkbox or slider request, make another edit, and confirm its acknowledgement precedes a reset, export or navigation. Reject the request and confirm that edits remain visible with no success notification or download. Export, reset and import a configuration containing custom rules, labels, help text, weights, a formula and badges; confirm the stored configuration round trips. Repeat an ordinary edit and rejected retry in the default Astro development server, including ClientRouter navigation. These checks establish browser persistence behavior; native Home Assistant and installed-device acceptance remain separate.
