/** Styles for the Office Email skill setup page and Client hard-confirmation send modal (light & dark tokens). */
export const emailStyles = `
.tp-email-confirm-dialog *, .tp-email-confirm-dialog *::before, .tp-email-confirm-dialog *::after { box-sizing: border-box; }

.tp-email-editor .tp-email-inline-actions { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 12px; margin-top: 4px; }
.tp-email-editor .tp-email-inline-actions-left { display: flex; flex-wrap: wrap; align-items: center; gap: 10px; }
.tp-email-editor .tp-email-outline { height: 32px; min-height: 32px; padding: 0 12px; border: 1px solid var(--dsw-alias-border-l4); border-radius: var(--dsw-radius-sm); background: var(--dsw-alias-bg-base); color: var(--dsw-alias-label-primary); font-size: 13px; line-height: 20px; }
.tp-email-editor .tp-email-outline:hover:not(:disabled) { background: var(--dsw-alias-interactive-bg-hover); }
.tp-email-editor .tp-email-clear-btn { height: 32px; min-height: 32px; padding: 0 12px; border: 1px solid color-mix(in oklab, var(--dsw-alias-state-error-primary, #dc2626) 32%, var(--dsw-alias-border-l4)); border-radius: var(--dsw-radius-sm); background: var(--dsw-alias-bg-base); color: var(--dsw-alias-state-error-primary, #dc2626); font-size: 13px; line-height: 20px; }
.tp-email-editor .tp-email-clear-btn:hover:not(:disabled) { background: color-mix(in oklab, var(--dsw-alias-state-error-primary, #dc2626) 8%, var(--dsw-alias-bg-base)); }

.tp-email-status-pill { display: inline-flex; align-items: center; gap: 6px; padding: 2px 10px; border-radius: 999px; font-size: 12px; line-height: 18px; font-weight: 500; background: var(--dsw-alias-interactive-bg-hover); color: var(--dsw-alias-label-secondary); }
.tp-email-status-pill[data-configured="true"] { background: color-mix(in oklab, var(--dsw-alias-state-success-primary, #16a34a) 12%, transparent); color: var(--dsw-alias-state-success-primary, #15803d); }
.tp-email-status-dot { width: 6px; height: 6px; border-radius: 999px; background: currentColor; flex: none; }

.tp-email-feedback-stack { display: grid; gap: 10px; min-width: 0; }
.tp-toolbox .tp-email-banner { margin: 0; display: flex; align-items: center; gap: 10px; padding: 10px 14px; border-radius: var(--dsw-radius-md); font-size: 13px; line-height: 19px; border: 1px solid var(--dsw-alias-border-l3); background: var(--dsw-alias-bg-layer-1); color: var(--dsw-alias-label-primary); }
.tp-toolbox .tp-email-banner[data-tone="info"] { border-color: color-mix(in oklab, var(--dsw-alias-state-business-primary, #2563eb) 32%, var(--dsw-alias-border-l3)); background: color-mix(in oklab, var(--dsw-alias-state-business-primary, #2563eb) 8%, var(--dsw-alias-bg-layer-1)); color: var(--dsw-alias-label-primary); }
.tp-toolbox .tp-email-banner[data-tone="success"] { border-color: color-mix(in oklab, var(--dsw-alias-state-success-primary, #16a34a) 36%, var(--dsw-alias-border-l3)); background: color-mix(in oklab, var(--dsw-alias-state-success-primary, #16a34a) 8%, var(--dsw-alias-bg-layer-1)); color: var(--dsw-alias-state-success-primary, #15803d); }
.tp-toolbox .tp-email-banner[data-tone="error"] { border-color: color-mix(in oklab, var(--dsw-alias-state-error-primary, #dc2626) 36%, var(--dsw-alias-border-l3)); background: color-mix(in oklab, var(--dsw-alias-state-error-primary, #dc2626) 8%, var(--dsw-alias-bg-layer-1)); color: var(--dsw-alias-state-error-primary, #dc2626); }

.tp-toolbox .tp-email-test-panel { margin: 0; display: grid; grid-template-columns: minmax(0, 1fr) minmax(0, 1fr); gap: 8px 16px; padding: 10px 14px; border-radius: var(--dsw-radius-md); border: 1px solid var(--dsw-alias-border-l3); background: var(--dsw-alias-bg-layer-1); color: var(--dsw-alias-label-primary); }
@container toolbox (max-width: 680px) { .tp-toolbox .tp-email-test-panel { grid-template-columns: minmax(0, 1fr); } }
.tp-email-test-row { display: flex; align-items: baseline; gap: 10px; font-size: 13px; line-height: 20px; }
.tp-email-test-badge { flex: none; display: inline-flex; align-items: center; padding: 1px 8px; border-radius: 6px; font-size: 12px; font-weight: 500; }
.tp-email-test-badge[data-ok="true"] { background: color-mix(in oklab, var(--dsw-alias-state-success-primary, #16a34a) 12%, transparent); color: var(--dsw-alias-state-success-primary, #15803d); }
.tp-email-test-badge[data-ok="false"] { background: color-mix(in oklab, var(--dsw-alias-state-error-primary, #dc2626) 12%, transparent); color: var(--dsw-alias-state-error-primary, #dc2626); }
.tp-email-test-msg { min-width: 0; overflow-wrap: anywhere; color: var(--dsw-alias-label-primary); }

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
