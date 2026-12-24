export const suggestionStyles = `
.tp-task-suggestions { --tp-card-glass:rgba(255, 255, 255, .55); --tp-card-glass-hover:rgba(255, 255, 255, .82); --tp-card-line:rgba(120, 150, 200, .24); box-sizing:border-box; width:100%; min-width:0; padding:20px 0 16px; color:var(--dsw-alias-label-primary); font-family:inherit; }
.tp-task-suggestions header { display:flex; align-items:center; justify-content:space-between; gap:8px; padding:0 4px 10px; color:var(--dsw-alias-label-secondary); font-size:12px; line-height:20px; }
.tp-task-suggestions header > div { display:flex; align-items:center; gap:12px; }
.tp-task-suggestions button { font:inherit; color:inherit; border:0; background:transparent; cursor:pointer; }
.tp-task-suggestions header button { padding:2px 0; white-space:nowrap; }
.tp-task-suggestions .tp-suggestions-close { display:flex; align-items:center; justify-content:center; width:24px; height:24px; border-radius:6px; }
.tp-task-suggestions ul { display:grid; grid-template-columns:repeat(auto-fit, minmax(180px, 1fr)); gap:12px; list-style:none; margin:0; padding:0; }
.tp-task-suggestions li { display:flex; min-width:0; }
.tp-task-suggestions li > button { box-sizing:border-box; display:flex; align-items:center; width:100%; min-height:72px; gap:12px; padding:12px 14px; border:1px solid var(--tp-card-line); border-radius:16px; background:var(--tp-card-glass); -webkit-backdrop-filter:blur(14px); backdrop-filter:blur(14px); text-align:left; transition:background-color 160ms ease, border-color 160ms ease; }
.tp-task-suggestions li > button[data-popover-open="true"] { background:var(--tp-card-glass-hover); border-color:light-dark(rgba(37, 99, 235, .36), rgba(96, 165, 250, .42)); }
.tp-suggestion-copy { display:flex; flex:1; flex-direction:column; gap:2px; min-width:0; }
.tp-suggestion-copy strong, .tp-suggestion-copy span { overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }
.tp-suggestion-copy strong { font-size:14px; font-weight:600; line-height:20px; }
.tp-suggestion-copy span { color:var(--dsw-alias-label-secondary); font-size:12px; line-height:18px; }
.tp-task-suggestions header button:hover:not(:disabled) { background:var(--dsw-alias-interactive-bg-hover); }
.tp-task-suggestions li > button:is(:hover, :focus-visible):not(:disabled) { background:var(--tp-card-glass-hover); }
.tp-task-suggestions button:focus-visible { outline:2px solid var(--dsw-alias-label-secondary); outline-offset:2px; }
.tp-task-suggestions button:disabled { opacity:.45; cursor:default; }
.tp-suggestion-icon { box-sizing:border-box; display:flex; align-items:center; justify-content:center; width:32px; height:32px; flex-shrink:0; border-radius:8px; overflow:hidden; }
.tp-suggestion-icon img { display:block; width:100%; height:100%; object-fit:contain; }
.tp-suggestion-feedback { margin:8px 4px 0; color:var(--dsw-alias-label-secondary); font-size:12px; line-height:20px; }
.tp-suggestions-setting { display:flex; align-items:center; justify-content:space-between; gap:24px; padding:12px 0; font-size:14px; }
.tp-suggestions-setting p { margin:4px 0 0; font-size:12px; color:var(--dsw-alias-label-secondary); }
.tp-suggestion-popover { position:fixed; z-index:1100; box-sizing:border-box; width:max-content; max-width:min(308px, calc(100vw - 24px)); border:1px solid light-dark(rgba(15, 23, 42, .09), rgba(255, 255, 255, .13)); border-radius:var(--dsw-radius-lg, 12px); box-shadow:light-dark(0 12px 30px rgba(15, 23, 42, .11), 0 14px 36px rgba(0, 0, 0, .48)); color:var(--dsw-alias-label-primary); font-family:inherit; animation:tp-suggestion-popover-in 150ms ease-out; }
.tp-suggestion-popover[data-popover-kind="ready"] { border-color:light-dark(rgba(30, 138, 62, .24), rgba(70, 191, 114, .32)); }
.tp-suggestion-popover *, .tp-suggestion-popover *::before, .tp-suggestion-popover *::after { box-sizing:border-box; }
.tp-suggestion-popover-arrow { position:absolute; left:var(--tp-popover-arrow-x, 50%); width:9px; height:9px; margin-left:-4.5px; background:var(--dsw-menu-surface-fill, light-dark(#ffffff, #2b2b2b)); border-top:1px solid light-dark(rgba(15, 23, 42, .09), rgba(255, 255, 255, .13)); border-left:1px solid light-dark(rgba(15, 23, 42, .09), rgba(255, 255, 255, .13)); pointer-events:none; }
.tp-suggestion-popover[data-popover-side="bottom"] .tp-suggestion-popover-arrow { top:-5px; transform:rotate(45deg); }
.tp-suggestion-popover[data-popover-side="top"] .tp-suggestion-popover-arrow { bottom:-5px; transform:rotate(225deg); }
.tp-suggestion-popover[data-popover-kind="ready"] .tp-suggestion-popover-arrow { border-top-color:light-dark(rgba(30, 138, 62, .24), rgba(70, 191, 114, .32)); border-left-color:light-dark(rgba(30, 138, 62, .24), rgba(70, 191, 114, .32)); }
.tp-suggestion-popover-body { display:flex; flex-direction:column; gap:10px; padding:12px 14px; }
.tp-suggestion-popover-message { display:flex; align-items:flex-start; gap:8px; }
.tp-suggestion-popover-dot { flex:none; width:7px; height:7px; margin-top:6px; border-radius:999px; background:var(--tpcowork-update-accent, #2563eb); }
.tp-suggestion-popover-dot[data-tone="warn"] { background:var(--tpcowork-force-update-warn, #b45309); }
.tp-suggestion-popover-message p { margin:0; font-size:13px; line-height:19px; color:var(--dsw-alias-label-primary); }
.tp-suggestion-popover-error { margin:-4px 0 0 15px; font-size:12px; line-height:18px; color:var(--dsw-alias-state-error-primary, #dc2626); }
.tp-suggestion-popover-actions { display:flex; align-items:center; justify-content:flex-end; }
.tp-suggestion-popover-btn { display:inline-flex; align-items:center; justify-content:center; gap:6px; height:30px; padding:0 13px; border:0; border-radius:8px; background:light-dark(#2563eb, #3b82f6); color:#ffffff; font:inherit; font-size:12.5px; font-weight:500; line-height:1; white-space:nowrap; cursor:pointer; transition:background-color 140ms ease, opacity 140ms ease; }
.tp-suggestion-popover-btn:hover:not(:disabled) { background:light-dark(#1d4ed8, #2563eb); }
.tp-suggestion-popover-btn:focus-visible { outline:2px solid var(--tpcowork-update-accent, #2563eb); outline-offset:2px; }
.tp-suggestion-popover-btn:disabled { opacity:.65; cursor:default; }
.tp-suggestion-popover-ready { display:flex; align-items:center; gap:8px; padding:10px 14px; font-size:13px; font-weight:500; line-height:19px; color:var(--dsw-alias-label-primary); white-space:nowrap; }
.tp-suggestion-popover-check { display:inline-flex; align-items:center; justify-content:center; flex:none; width:20px; height:20px; border-radius:999px; background:color-mix(in oklab, var(--tpcowork-success, #1e8a3e) 14%, transparent); color:var(--tpcowork-success, #1e8a3e); }
@keyframes tp-suggestion-popover-in { from { opacity:0; transform:translateY(-3px); } to { opacity:1; transform:translateY(0); } }
body[data-ds-dark-theme] .tp-task-suggestions { --tp-card-glass:rgba(16, 30, 58, .62); --tp-card-glass-hover:rgba(23, 38, 72, .86); --tp-card-line:rgba(150, 185, 240, .22); }
@media(max-width:600px) { .tp-task-suggestions { padding-top:16px; } }
@media(prefers-reduced-motion:reduce) { .tp-task-suggestions li > button, .tp-suggestion-popover-btn { transition:none; } .tp-suggestion-popover { animation:none; } }
`
