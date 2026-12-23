/** Styles for the Client hard-confirmation send modal (light & dark tokens). */
export const emailStyles = `
.tp-email-confirm-dialog *, .tp-email-confirm-dialog *::before, .tp-email-confirm-dialog *::after { box-sizing: border-box; }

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
