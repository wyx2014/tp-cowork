/**
 * Styles for Settings → Mail & Phone (independent of `.tp-toolbox`, aligned with General / Appearance cards).
 * Uses DSH semantic tokens and paired TP Cowork theme variables for clean light and dark rendering.
 */
export const mailPhoneStyles = `
.tp-mp-page {
  display: flex;
  flex-direction: column;
  gap: 20px;
  min-width: 0;
  color: var(--dsw-alias-label-primary);
  font-family: inherit;
  font-size: 14px;
  line-height: 20px;
}
.tp-mp-page *, .tp-mp-page *::before, .tp-mp-page *::after {
  box-sizing: border-box;
}
.tp-mp-intro {
  margin: -16px 0 4px;
  font-size: 14px;
  line-height: 22px;
  color: var(--tpcowork-settings-subtle, var(--dsw-alias-label-secondary));
}

.tp-mp-card {
  border: 1px solid var(--dsw-alias-border-l3);
  border-radius: 12px;
  background: var(--dsw-alias-bg-layer-1);
  overflow: hidden;
  scroll-margin-top: 20px;
  transition: border-color 220ms ease, box-shadow 220ms ease;
}
.tp-mp-card[data-highlighted="true"] {
  border-color: var(--tpcowork-update-accent, #2563eb);
  box-shadow: 0 0 0 3px color-mix(in oklab, var(--tpcowork-update-accent, #2563eb) 16%, transparent);
}

.tp-mp-card-header {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 16px;
  padding: 16px 20px;
  border-bottom: 1px solid var(--dsw-alias-border-l3);
}
.tp-mp-card-heading {
  min-width: 0;
  flex: 1;
}
.tp-mp-card-title {
  margin: 0;
  font-size: 15px;
  line-height: 22px;
  font-weight: 600;
  color: var(--dsw-alias-label-primary);
}
.tp-mp-card-desc {
  margin: 3px 0 0;
  font-size: 13px;
  line-height: 20px;
  color: var(--tpcowork-settings-subtle, var(--dsw-alias-label-secondary));
}

.tp-mp-pill {
  flex: none;
  display: inline-flex;
  align-items: center;
  gap: 6px;
  margin-top: 2px;
  padding: 3px 10px;
  border-radius: 999px;
  font-size: 12px;
  line-height: 18px;
  font-weight: 500;
  white-space: nowrap;
  background: var(--dsw-alias-interactive-bg-hover);
  color: var(--dsw-alias-label-secondary);
}
.tp-mp-pill[data-tone="ready"] {
  background: color-mix(in oklab, var(--tpcowork-success, #1e8a3e) 12%, transparent);
  color: var(--tpcowork-success, #1e8a3e);
}
.tp-mp-pill[data-tone="warn"] {
  background: color-mix(in oklab, var(--tpcowork-force-update-warn, #b45309) 12%, transparent);
  color: var(--tpcowork-force-update-warn, #b45309);
}
.tp-mp-pill-dot {
  width: 6px;
  height: 6px;
  border-radius: 999px;
  background: currentColor;
  flex: none;
}

.tp-mp-card-body {
  display: flex;
  flex-direction: column;
  gap: 16px;
  padding: 18px 20px 20px;
}
.tp-mp-form {
  display: flex;
  flex-direction: column;
  gap: 16px;
  margin: 0;
}
.tp-mp-loading {
  margin: 0;
  font-size: 13px;
  line-height: 20px;
  color: var(--dsw-alias-label-secondary);
}

.tp-mp-grid-2 {
  display: grid;
  grid-template-columns: minmax(0, 1fr) minmax(0, 1fr);
  gap: 14px 16px;
  align-items: start;
}

.tp-mp-field {
  display: flex;
  flex-direction: column;
  gap: 6px;
  min-width: 0;
}
.tp-mp-field label {
  font-size: 13px;
  line-height: 18px;
  font-weight: 500;
  color: var(--dsw-alias-label-primary);
}
.tp-mp-input {
  width: 100%;
  min-width: 0;
  height: 36px;
  padding: 0 12px;
  border: 1px solid var(--dsw-alias-border-l3);
  border-radius: 8px;
  background: var(--dsw-alias-bg-base);
  color: var(--dsw-alias-label-primary);
  font: inherit;
  font-size: 13.5px;
  line-height: 20px;
  outline: none;
  transition: border-color 150ms ease, background-color 150ms ease, box-shadow 150ms ease;
}
.tp-mp-input::placeholder {
  color: var(--dsw-alias-label-tertiary, var(--dsw-alias-label-caption));
  opacity: 1;
}
.tp-mp-input:hover:not(:disabled) {
  border-color: var(--dsw-alias-border-l4);
}
.tp-mp-input:focus {
  border-color: var(--tpcowork-update-accent, #2563eb);
  background: var(--dsw-alias-bg-layer-1);
  box-shadow: 0 0 0 2px color-mix(in oklab, var(--tpcowork-update-accent, #2563eb) 14%, transparent);
}
.tp-mp-input:disabled {
  opacity: 0.55;
  cursor: not-allowed;
}
.tp-mp-field-hint {
  margin: 0;
  font-size: 12px;
  line-height: 18px;
  color: var(--tpcowork-settings-subtle, var(--dsw-alias-label-secondary));
}
.tp-mp-hint {
  margin: -4px 0 0;
  font-size: 12.5px;
  line-height: 19px;
  color: var(--tpcowork-settings-subtle, var(--dsw-alias-label-secondary));
}

/* Segmented control for office phone type */
.tp-mp-segment-row {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 10px 16px;
}
.tp-mp-segment-label {
  font-size: 13px;
  line-height: 18px;
  font-weight: 500;
  color: var(--dsw-alias-label-primary);
}
.tp-mp-segment {
  display: inline-flex;
  align-items: center;
  gap: 3px;
  padding: 3px;
  border-radius: 10px;
  border: 1px solid var(--dsw-alias-border-l3);
  background: var(--dsw-alias-bg-base);
}
.tp-mp-segment-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  height: 30px;
  padding: 0 14px;
  border: 0;
  border-radius: 7px;
  background: transparent;
  color: var(--dsw-alias-label-secondary);
  font: inherit;
  font-size: 13px;
  line-height: 18px;
  font-weight: 500;
  cursor: pointer;
  transition: background-color 150ms ease, color 150ms ease, box-shadow 150ms ease;
}
.tp-mp-segment-btn:hover:not(:disabled):not([aria-checked="true"]) {
  color: var(--dsw-alias-label-primary);
  background: var(--dsw-alias-interactive-bg-hover);
}
.tp-mp-segment-btn[aria-checked="true"] {
  background: var(--dsw-alias-bg-layer-2, var(--dsw-alias-bg-layer-1));
  color: var(--dsw-alias-label-primary);
  box-shadow: 0 1px 2px rgba(0, 0, 0, 0.08), 0 0 0 1px var(--dsw-alias-border-l3);
}
.tp-mp-segment-btn:focus-visible {
  outline: 2px solid var(--tpcowork-update-accent, #2563eb);
  outline-offset: 1px;
}
.tp-mp-segment-btn:disabled {
  opacity: 0.55;
  cursor: not-allowed;
}

.tp-mp-note {
  margin: 0;
  padding: 12px 14px;
  border: 1px solid var(--dsw-alias-border-l3);
  border-radius: 10px;
  background: var(--dsw-alias-bg-base);
  font-size: 13px;
  line-height: 20px;
  color: var(--dsw-alias-label-secondary);
}

.tp-mp-extension-row {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 10px;
}
.tp-mp-extension-input {
  width: 148px;
  flex: none;
}
.tp-mp-matched-chip {
  display: inline-flex;
  align-items: center;
  padding: 4px 10px;
  border-radius: 8px;
  background: color-mix(in oklab, var(--tpcowork-success, #1e8a3e) 10%, transparent);
  color: var(--tpcowork-success, #1e8a3e);
  font-size: 12.5px;
  line-height: 18px;
  font-weight: 500;
  overflow-wrap: anywhere;
}

.tp-mp-details {
  border-top: 1px solid var(--dsw-alias-border-l3);
  padding-top: 12px;
}
.tp-mp-details > summary {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  cursor: pointer;
  list-style: none;
  font-size: 13px;
  line-height: 20px;
  font-weight: 500;
  color: var(--dsw-alias-label-secondary);
  user-select: none;
}
.tp-mp-details > summary::-webkit-details-marker {
  display: none;
}
.tp-mp-details > summary::before {
  content: '';
  width: 6px;
  height: 6px;
  border-right: 1.5px solid currentColor;
  border-bottom: 1.5px solid currentColor;
  transform: rotate(-45deg);
  transition: transform 150ms ease;
  margin-right: 2px;
}
.tp-mp-details[open] > summary::before {
  transform: rotate(45deg);
}
.tp-mp-details > summary:hover {
  color: var(--dsw-alias-label-primary);
}
.tp-mp-details > summary:focus-visible {
  outline: 2px solid var(--tpcowork-update-accent, #2563eb);
  outline-offset: 2px;
  border-radius: 4px;
}
.tp-mp-details-body {
  display: flex;
  flex-direction: column;
  gap: 14px;
  margin-top: 14px;
}
.tp-mp-directory-row {
  display: flex;
  align-items: center;
  gap: 10px;
}
.tp-mp-directory-row .tp-mp-input {
  flex: 1;
}

/* Action bars and buttons */
.tp-mp-actions {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  padding-top: 2px;
}
.tp-mp-actions-main {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 10px;
}
.tp-mp-actions-hint {
  margin: 0;
  font-size: 12px;
  line-height: 18px;
  color: var(--tpcowork-settings-subtle, var(--dsw-alias-label-secondary));
}

.tp-mp-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 6px;
  height: 34px;
  min-height: 34px;
  padding: 0 14px;
  border-radius: 8px;
  border: 1px solid transparent;
  font: inherit;
  font-size: 13px;
  line-height: 20px;
  font-weight: 500;
  cursor: pointer;
  white-space: nowrap;
  transition: background-color 150ms ease, border-color 150ms ease, color 150ms ease, opacity 150ms ease;
}
.tp-mp-btn:focus-visible {
  outline: 2px solid var(--tpcowork-update-accent, #2563eb);
  outline-offset: 2px;
}
.tp-mp-btn:disabled {
  opacity: 0.45;
  cursor: not-allowed;
}
.tp-mp-btn-primary {
  background: var(--dsw-alias-button-primary-fill, var(--tpcowork-update-primary-bg, #111827));
  color: var(--dsw-alias-label-primary-foreground, var(--tpcowork-update-primary-fg, #ffffff));
}
.tp-mp-btn-primary:hover:not(:disabled) {
  background: var(--dsw-alias-button-primary-hover);
}
.tp-mp-btn-outline {
  border-color: var(--dsw-alias-border-l4);
  background: var(--dsw-alias-bg-layer-1);
  color: var(--dsw-alias-label-primary);
}
.tp-mp-btn-outline:hover:not(:disabled) {
  background: var(--dsw-alias-interactive-bg-hover);
}
.tp-mp-btn-danger {
  border-color: color-mix(in oklab, var(--dsw-alias-state-error-primary, #dc2626) 30%, var(--dsw-alias-border-l3));
  background: transparent;
  color: var(--dsw-alias-state-error-primary, #dc2626);
}
.tp-mp-btn-danger:hover:not(:disabled) {
  background: color-mix(in oklab, var(--dsw-alias-state-error-primary, #dc2626) 8%, transparent);
}
.tp-mp-btn-return {
  flex: none;
  border-color: color-mix(in oklab, var(--tpcowork-success, #1e8a3e) 36%, var(--dsw-alias-border-l3));
  background: var(--dsw-alias-bg-layer-1);
  color: var(--tpcowork-success, #1e8a3e);
}
.tp-mp-btn-return:hover:not(:disabled) {
  background: color-mix(in oklab, var(--tpcowork-success, #1e8a3e) 12%, var(--dsw-alias-bg-layer-1));
  border-color: color-mix(in oklab, var(--tpcowork-success, #1e8a3e) 50%, var(--dsw-alias-border-l3));
}
.tp-mp-btn-sm {
  height: 28px;
  min-height: 28px;
  padding: 0 10px;
  font-size: 12.5px;
}

/* Banners, disabled skill notice, issues, and connection test results */
.tp-mp-feedback {
  display: flex;
  flex-direction: column;
  gap: 10px;
  min-width: 0;
}
.tp-mp-banner {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  margin: 0;
  padding: 10px 14px;
  border-radius: 10px;
  border: 1px solid var(--dsw-alias-border-l3);
  background: var(--dsw-alias-bg-base);
  font-size: 13px;
  line-height: 19px;
  color: var(--dsw-alias-label-primary);
}
.tp-mp-banner[data-tone="info"] {
  border-color: color-mix(in oklab, var(--tpcowork-update-accent, #2563eb) 28%, var(--dsw-alias-border-l3));
  background: color-mix(in oklab, var(--tpcowork-update-accent, #2563eb) 7%, var(--dsw-alias-bg-layer-1));
}
.tp-mp-banner[data-tone="warn"] {
  border-color: color-mix(in oklab, var(--tpcowork-force-update-warn, #b45309) 30%, var(--dsw-alias-border-l3));
  background: color-mix(in oklab, var(--tpcowork-force-update-warn, #b45309) 8%, var(--dsw-alias-bg-layer-1));
}
.tp-mp-banner[data-tone="success"] {
  border-color: color-mix(in oklab, var(--tpcowork-success, #1e8a3e) 32%, var(--dsw-alias-border-l3));
  background: color-mix(in oklab, var(--tpcowork-success, #1e8a3e) 8%, var(--dsw-alias-bg-layer-1));
  color: var(--tpcowork-success, #1e8a3e);
}
.tp-mp-banner[data-tone="error"] {
  border-color: color-mix(in oklab, var(--dsw-alias-state-error-primary, #dc2626) 32%, var(--dsw-alias-border-l3));
  background: color-mix(in oklab, var(--dsw-alias-state-error-primary, #dc2626) 8%, var(--dsw-alias-bg-layer-1));
  color: var(--dsw-alias-state-error-primary, #dc2626);
}
.tp-mp-issues {
  margin: 0;
  padding: 10px 14px 10px 30px;
  border-radius: 10px;
  border: 1px solid color-mix(in oklab, var(--tpcowork-force-update-warn, #b45309) 30%, var(--dsw-alias-border-l3));
  background: color-mix(in oklab, var(--tpcowork-force-update-warn, #b45309) 8%, var(--dsw-alias-bg-layer-1));
  color: var(--dsw-alias-label-primary);
  font-size: 13px;
  line-height: 20px;
}
.tp-mp-issues li + li {
  margin-top: 4px;
}

.tp-mp-test-panel {
  display: grid;
  grid-template-columns: minmax(0, 1fr) minmax(0, 1fr);
  gap: 10px 16px;
  padding: 12px 14px;
  border-radius: 10px;
  border: 1px solid var(--dsw-alias-border-l3);
  background: var(--dsw-alias-bg-base);
}
.tp-mp-test-row {
  display: flex;
  align-items: baseline;
  gap: 10px;
  min-width: 0;
  font-size: 13px;
  line-height: 20px;
}
.tp-mp-test-badge {
  flex: none;
  display: inline-flex;
  align-items: center;
  padding: 1px 8px;
  border-radius: 6px;
  font-size: 12px;
  font-weight: 500;
}
.tp-mp-test-badge[data-ok="true"] {
  background: color-mix(in oklab, var(--tpcowork-success, #1e8a3e) 12%, transparent);
  color: var(--tpcowork-success, #1e8a3e);
}
.tp-mp-test-badge[data-ok="false"] {
  background: color-mix(in oklab, var(--dsw-alias-state-error-primary, #dc2626) 12%, transparent);
  color: var(--dsw-alias-state-error-primary, #dc2626);
}
.tp-mp-test-msg {
  min-width: 0;
  overflow-wrap: anywhere;
  color: var(--dsw-alias-label-primary);
}

@media (max-width: 639px) {
  .tp-mp-card-header {
    flex-wrap: wrap;
    padding: 14px 16px;
  }
  .tp-mp-card-body {
    padding: 16px;
  }
  .tp-mp-grid-2,
  .tp-mp-test-panel {
    grid-template-columns: minmax(0, 1fr);
  }
  .tp-mp-directory-row {
    flex-wrap: wrap;
  }
  .tp-mp-extension-input {
    width: 100%;
    flex: 1 1 120px;
  }
}
`
