/** Styles for Settings → Email and the Client hard-confirmation send modal (light & dark tokens). */
export const emailStyles = `
.tp-email-page { display: grid; gap: 12px; min-width: 0; color: var(--dsw-alias-label-primary); font-family: inherit; font-size: 14px; line-height: 20px; }
.tp-email-page *, .tp-email-page *::before, .tp-email-page *::after,
.tp-email-confirm-dialog *, .tp-email-confirm-dialog *::before, .tp-email-confirm-dialog *::after { box-sizing: border-box; }
.tp-email-intro { margin: -18px 0 2px; font-size: 13px; line-height: 20px; color: var(--tpcowork-settings-subtle, var(--dsw-alias-label-secondary)); }
.tp-email-banner { display: flex; align-items: center; gap: 10px; padding: 9px 14px; border-radius: 10px; font-size: 13px; line-height: 18px; border: 1px solid var(--dsw-alias-border-l3); background: var(--dsw-alias-bg-layer-1); color: var(--dsw-alias-label-primary); }
.tp-email-banner[data-tone="info"] { border-color: color-mix(in oklab, var(--dsw-alias-state-business-primary, #2563eb) 32%, var(--dsw-alias-border-l3)); background: color-mix(in oklab, var(--dsw-alias-state-business-primary, #2563eb) 8%, var(--dsw-alias-bg-layer-1)); }
.tp-email-banner[data-tone="success"] { border-color: color-mix(in oklab, var(--dsw-alias-state-success-primary, #16a34a) 36%, var(--dsw-alias-border-l3)); background: color-mix(in oklab, var(--dsw-alias-state-success-primary, #16a34a) 8%, var(--dsw-alias-bg-layer-1)); color: var(--dsw-alias-state-success-primary, #15803d); }
.tp-email-banner[data-tone="error"] { border-color: color-mix(in oklab, var(--dsw-alias-state-error-primary, #dc2626) 36%, var(--dsw-alias-border-l3)); background: color-mix(in oklab, var(--dsw-alias-state-error-primary, #dc2626) 8%, var(--dsw-alias-bg-layer-1)); color: var(--dsw-alias-state-error-primary, #dc2626); }

.tp-email-card { border: 1px solid var(--dsw-alias-border-l3); border-radius: 12px; background: var(--dsw-alias-bg-layer-1); overflow: hidden; }
.tp-email-card-header { display: flex; align-items: center; justify-content: space-between; gap: 12px; padding: 10px 16px; border-bottom: 1px solid var(--dsw-alias-border-l3); }
.tp-email-card-title { margin: 0; font-size: 14px; font-weight: 500; line-height: 20px; color: var(--dsw-alias-label-primary); }
.tp-email-status-pill { display: inline-flex; align-items: center; gap: 6px; padding: 2px 10px; border-radius: 999px; font-size: 12px; line-height: 18px; font-weight: 500; background: var(--dsw-alias-interactive-bg-hover); color: var(--dsw-alias-label-secondary); }
.tp-email-status-pill[data-configured="true"] { background: color-mix(in oklab, var(--dsw-alias-state-success-primary, #16a34a) 12%, transparent); color: var(--dsw-alias-state-success-primary, #15803d); }
.tp-email-status-dot { width: 6px; height: 6px; border-radius: 999px; background: currentColor; flex: none; }

.tp-email-section-body { display: grid; gap: 12px; padding: 14px 16px; }
.tp-email-field { display: grid; gap: 5px; min-width: 0; align-content: start; }
.tp-email-field label { font-size: 13px; line-height: 18px; font-weight: 500; color: var(--dsw-alias-label-primary); }
.tp-email-field-hint { margin: 0; font-size: 12px; line-height: 17px; color: var(--tpcowork-settings-subtle, var(--dsw-alias-label-secondary)); }
.tp-email-input, .tp-email-select { width: 100%; height: 34px; padding: 0 11px; border: 1px solid var(--dsw-alias-border-l3); border-radius: 8px; background: var(--dsw-alias-bg-base); color: var(--dsw-alias-label-primary); font: inherit; font-size: 13.5px; outline: none; transition: border-color 150ms; }
.tp-email-input::placeholder { color: var(--dsw-alias-label-tertiary, var(--dsw-alias-label-caption)); opacity: 1; }
.tp-email-input:hover:not(:disabled), .tp-email-select:hover:not(:disabled) { border-color: var(--dsw-alias-border-l2, var(--dsw-alias-border-l4)); }
.tp-email-input:focus, .tp-email-select:focus { border-color: var(--dsw-alias-state-business-primary, #2563eb); }
.tp-email-input:disabled, .tp-email-select:disabled { opacity: .55; cursor: not-allowed; }

.tp-email-two-col { display: grid; grid-template-columns: minmax(0, 1fr) minmax(0, 1fr); gap: 14px; align-items: start; }
.tp-email-protocol-block { display: grid; gap: 8px; }
.tp-email-protocol-block + .tp-email-protocol-block { padding-top: 12px; border-top: 1px solid var(--dsw-alias-border-l3); }
.tp-email-protocol-heading { margin: 0; font-size: 12.5px; font-weight: 500; line-height: 18px; color: var(--dsw-alias-label-secondary); }
.tp-email-endpoint-grid { display: grid; grid-template-columns: minmax(0, 1.5fr) 100px 140px; gap: 10px; align-items: start; }
@media (max-width: 680px) {
  .tp-email-two-col, .tp-email-endpoint-grid { grid-template-columns: minmax(0, 1fr); }
}

.tp-email-switch-row { display: flex; align-items: center; justify-content: space-between; gap: 16px; padding: 10px 16px; border-top: 1px solid var(--dsw-alias-border-l3); }
.tp-email-switch-text { min-width: 0; }
.tp-email-switch-label { font-size: 13.5px; line-height: 19px; font-weight: 500; color: var(--dsw-alias-label-primary); }
.tp-email-switch-desc { margin-top: 2px; font-size: 12.5px; line-height: 18px; color: var(--tpcowork-settings-subtle, var(--dsw-alias-label-secondary)); }

.tp-email-test-panel { display: grid; grid-template-columns: minmax(0, 1fr) minmax(0, 1fr); gap: 8px 16px; padding: 9px 14px; border-radius: 10px; border: 1px solid var(--dsw-alias-border-l3); background: var(--dsw-alias-bg-layer-1); }
@media (max-width: 680px) { .tp-email-test-panel { grid-template-columns: minmax(0, 1fr); } }
.tp-email-test-row { display: flex; align-items: baseline; gap: 10px; font-size: 13px; line-height: 20px; }
.tp-email-test-badge { flex: none; display: inline-flex; align-items: center; padding: 1px 8px; border-radius: 6px; font-size: 12px; font-weight: 500; }
.tp-email-test-badge[data-ok="true"] { background: color-mix(in oklab, var(--dsw-alias-state-success-primary, #16a34a) 12%, transparent); color: var(--dsw-alias-state-success-primary, #15803d); }
.tp-email-test-badge[data-ok="false"] { background: color-mix(in oklab, var(--dsw-alias-state-error-primary, #dc2626) 12%, transparent); color: var(--dsw-alias-state-error-primary, #dc2626); }
.tp-email-test-msg { min-width: 0; overflow-wrap: anywhere; color: var(--dsw-alias-label-primary); }

.tp-email-actions { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 12px; }
.tp-email-actions-main { display: flex; flex-wrap: wrap; align-items: center; gap: 10px; }
.tp-email-clear-btn { color: var(--dsw-alias-state-error-primary, #dc2626) !important; }

/* Hard-confirmation modal for outgoing SMTP messages */
.tp-email-confirm-dialog { width: min(640px, calc(100vw - 32px)); max-height: calc(100vh - 48px); }
.tp-email-confirm-content { min-height: 0; overflow: auto; }
.tp-email-confirm-stack { display: grid; gap: 14px; min-width: 0; }
.tp-email-confirm-badges { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; }
.tp-email-confirm-tag { display: inline-flex; align-items: center; padding: 2px 8px; border-radius: 6px; font-size: 12px; line-height: 18px; font-weight: 500; background: color-mix(in oklab, var(--dsw-alias-state-business-primary, #2563eb) 12%, transparent); color: var(--dsw-alias-state-business-primary, #2563eb); }
.tp-email-confirm-queue { background: var(--dsw-alias-interactive-bg-hover); color: var(--dsw-alias-label-secondary); }
.tp-email-confirm-meta { display: grid; gap: 8px; padding: 12px 14px; border: 1px solid var(--dsw-alias-border-l3); border-radius: 10px; background: var(--dsw-alias-bg-layer-1); margin: 0; }
.tp-email-confirm-row { display: grid; grid-template-columns: 64px minmax(0, 1fr); gap: 10px; align-items: baseline; font-size: 13px; line-height: 20px; }
.tp-email-confirm-row dt { margin: 0; color: var(--dsw-alias-label-secondary); font-weight: 500; }
.tp-email-confirm-row dd { margin: 0; min-width: 0; color: var(--dsw-alias-label-primary); overflow-wrap: anywhere; }
.tp-email-confirm-subject { font-weight: 500; }
.tp-email-confirm-chips { display: flex; flex-wrap: wrap; gap: 6px; }
.tp-email-confirm-chip { display: inline-flex; align-items: center; padding: 1px 8px; border-radius: 6px; background: var(--dsw-alias-interactive-bg-hover); color: var(--dsw-alias-label-primary); font-size: 12px; line-height: 18px; max-width: 100%; overflow-wrap: anywhere; }
.tp-email-confirm-section { display: grid; gap: 6px; min-width: 0; }
.tp-email-confirm-section-head { display: flex; align-items: center; justify-content: space-between; gap: 8px; font-size: 12px; line-height: 18px; color: var(--dsw-alias-label-secondary); }
.tp-email-confirm-section-title { font-weight: 500; }
.tp-email-confirm-body { margin: 0; padding: 12px 14px; border: 1px solid var(--dsw-alias-border-l3); border-radius: 10px; background: var(--dsw-alias-bg-base); color: var(--dsw-alias-label-primary); font-family: inherit; font-size: 13px; line-height: 21px; white-space: pre-wrap; overflow-wrap: anywhere; max-height: 220px; overflow: auto; }
.tp-email-confirm-attachments { list-style: none; margin: 0; padding: 8px 12px; border: 1px solid var(--dsw-alias-border-l3); border-radius: 10px; background: var(--dsw-alias-bg-layer-1); display: grid; gap: 6px; }
.tp-email-confirm-attachment { display: flex; align-items: center; justify-content: space-between; gap: 12px; font-size: 13px; line-height: 20px; min-width: 0; }
.tp-email-confirm-att-name { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-weight: 500; color: var(--dsw-alias-label-primary); }
.tp-email-confirm-att-meta { flex: none; font-size: 12px; color: var(--dsw-alias-label-secondary); }
.tp-email-confirm-footer { display: flex; align-items: center; justify-content: space-between; gap: 12px; width: 100%; }
.tp-email-confirm-timer { font-size: 12px; line-height: 18px; color: var(--dsw-alias-label-secondary); }
.tp-email-confirm-buttons { display: flex; align-items: center; gap: 10px; }
`
