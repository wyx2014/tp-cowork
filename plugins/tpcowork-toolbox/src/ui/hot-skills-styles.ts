/** Styles for the sidebar Hot Skills pill trigger and portaled Top 10 dropdown. */
export const hotSkillsStyles = `
.tp-hot-skills-root {
  display: inline-flex;
  align-items: center;
  flex: none;
  max-width: 100%;
  -webkit-app-region: no-drag;
}

.tp-hot-skills-trigger {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 4px;
  height: 26px;
  padding: 0 8px 0 10px;
  border: 1px solid light-dark(rgba(15, 23, 42, 0.09), rgba(255, 255, 255, 0.11));
  border-radius: 999px;
  background: light-dark(rgba(255, 255, 255, 0.78), rgba(255, 255, 255, 0.07));
  color: var(--dsw-alias-label-primary);
  box-shadow: light-dark(0 1px 2px rgba(15, 23, 42, 0.04), 0 1px 2px rgba(0, 0, 0, 0.22));
  font-family: inherit;
  font-size: clamp(11px, calc(12px + var(--dsh-content-font-delta, 0px) * 0.4), 13.5px);
  font-weight: 500;
  line-height: 1;
  white-space: nowrap;
  cursor: pointer;
  user-select: none;
  -webkit-app-region: no-drag;
  transition: background-color 140ms ease, border-color 140ms ease, box-shadow 140ms ease, color 140ms ease;
}

.tp-hot-skills-trigger:hover {
  background: light-dark(#ffffff, rgba(255, 255, 255, 0.12));
  border-color: light-dark(rgba(15, 23, 42, 0.14), rgba(255, 255, 255, 0.18));
  box-shadow: light-dark(0 1px 4px rgba(15, 23, 42, 0.07), 0 2px 6px rgba(0, 0, 0, 0.28));
}

.tp-hot-skills-trigger:active {
  background: light-dark(rgba(255, 255, 255, 0.96), rgba(255, 255, 255, 0.15));
}

.tp-hot-skills-trigger[aria-expanded='true'] {
  background: light-dark(#ffffff, rgba(255, 255, 255, 0.14));
  border-color: light-dark(rgba(37, 99, 235, 0.28), rgba(96, 165, 250, 0.36));
  box-shadow: light-dark(0 1px 4px rgba(37, 99, 235, 0.09), 0 2px 8px rgba(0, 0, 0, 0.32));
}

.tp-hot-skills-trigger:focus-visible {
  outline: var(--dsw-focus-ring-width, 2px) solid var(--dsw-focus-ring-color, var(--dsw-alias-state-business-primary));
  outline-offset: 2px;
}

.tp-hot-skills-chevron {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  flex: none;
  color: var(--dsw-alias-label-secondary);
  transition: transform 160ms ease;
}

.tp-hot-skills-trigger[aria-expanded='true'] .tp-hot-skills-chevron {
  transform: rotate(180deg);
}

.tp-hot-skills-menu {
  position: fixed;
  z-index: 1100;
  display: flex;
  flex-direction: column;
  width: 316px;
  max-width: calc(100vw - 24px);
  box-sizing: border-box;
  border: 1px solid light-dark(rgba(15, 23, 42, 0.08), rgba(255, 255, 255, 0.11));
  border-radius: var(--dsw-radius-lg, 12px);
  box-shadow: light-dark(
    0 12px 32px rgba(15, 23, 42, 0.1),
    0 14px 36px rgba(0, 0, 0, 0.45)
  );
  color: var(--dsw-alias-label-primary);
  font-family: inherit;
  --dsh-scrollbar-thumb: var(--dsw-alias-scrollbar-bg-l2);
  --dsh-scrollbar-thumb-hover: var(--dsw-alias-scrollbar-hover-l2);
}

.tp-hot-skills-menu *,
.tp-hot-skills-menu *::before,
.tp-hot-skills-menu *::after {
  box-sizing: border-box;
}

.tp-hot-skills-header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  padding: 10px 10px 8px 12px;
  border-bottom: 0.5px solid var(--dsw-alias-border-l2);
}

.tp-hot-skills-header-title {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font-size: 12px;
  font-weight: 500;
  line-height: 18px;
  color: var(--dsw-alias-label-secondary);
}

.tp-hot-skills-refresh {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  flex: none;
  width: 24px;
  height: 24px;
  padding: 0;
  border: 0;
  border-radius: 6px;
  background: transparent;
  color: var(--dsw-alias-label-tertiary);
  cursor: pointer;
  transition: background-color 140ms ease, color 140ms ease;
}

.tp-hot-skills-refresh:hover:not(:disabled) {
  background: var(--dsw-alias-interactive-bg-hover);
  color: var(--dsw-alias-label-primary);
}

.tp-hot-skills-refresh:focus-visible {
  outline: var(--dsw-focus-ring-width, 2px) solid var(--dsw-focus-ring-color, var(--dsw-alias-state-business-primary));
  outline-offset: 1px;
}

.tp-hot-skills-refresh:disabled {
  cursor: default;
}

.tp-hot-skills-refresh[data-loading='true'] svg {
  animation: tp-store-spin 0.9s linear infinite;
}

.tp-hot-skills-body {
  display: flex;
  flex-direction: column;
  gap: 2px;
  max-height: min(400px, calc(100vh - 140px));
  padding: 6px;
  overflow-y: auto;
  overscroll-behavior: contain;
}

.tp-hot-skills-state {
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: 10px;
  min-height: 128px;
  padding: 20px 14px;
  text-align: center;
  font-size: 12.5px;
  line-height: 19px;
  color: var(--dsw-alias-label-secondary);
}

.tp-hot-skills-state-inline {
  display: inline-flex;
  align-items: center;
  gap: 8px;
}

.tp-hot-skills-retry {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  height: 28px;
  padding: 0 12px;
  border: 1px solid var(--dsw-alias-border-l3);
  border-radius: 999px;
  background: light-dark(#ffffff, rgba(255, 255, 255, 0.06));
  color: var(--dsw-alias-label-primary);
  font: inherit;
  font-size: 12px;
  font-weight: 500;
  cursor: pointer;
  transition: background-color 140ms ease, border-color 140ms ease;
}

.tp-hot-skills-retry:hover {
  background: var(--dsw-alias-interactive-bg-hover);
  border-color: var(--dsw-alias-border-l4);
}

.tp-hot-skills-retry:focus-visible {
  outline: var(--dsw-focus-ring-width, 2px) solid var(--dsw-focus-ring-color, var(--dsw-alias-state-business-primary));
  outline-offset: 2px;
}

.tp-hot-skills-row {
  display: flex;
  align-items: center;
  gap: 6px;
  min-width: 0;
  border-radius: 8px;
  transition: background-color 120ms ease;
}

.tp-hot-skills-row:hover,
.tp-hot-skills-row:focus-within {
  background: var(--dsw-alias-interactive-bg-hover);
}

.tp-hot-skills-row-main {
  display: flex;
  align-items: center;
  gap: 8px;
  flex: 1;
  min-width: 0;
  padding: 7px 8px;
  border: 0;
  border-radius: 8px;
  background: transparent;
  color: inherit;
  font: inherit;
  text-align: left;
  cursor: pointer;
}

.tp-hot-skills-row-main:focus-visible {
  outline: none;
  box-shadow: inset 0 0 0 1.5px var(--dsw-focus-ring-color, var(--dsw-alias-state-business-primary));
}

.tp-hot-skills-row[data-has-action='true'] .tp-hot-skills-row-main {
  padding-right: 4px;
}

.tp-hot-skills-rank {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  flex: none;
  width: 20px;
  height: 20px;
  border-radius: 6px;
  font-size: 11px;
  font-weight: 600;
  line-height: 1;
  font-variant-numeric: tabular-nums;
  color: var(--dsw-alias-label-tertiary);
  background: light-dark(rgba(15, 23, 42, 0.04), rgba(255, 255, 255, 0.05));
}

.tp-hot-skills-rank[data-top='true'] {
  color: light-dark(#2563eb, #7cb4ff);
  background: light-dark(rgba(37, 99, 235, 0.09), rgba(96, 165, 250, 0.16));
}

.tp-hot-skills-info {
  display: flex;
  flex-direction: column;
  flex: 1;
  min-width: 0;
  gap: 1px;
}

.tp-hot-skills-title-line {
  display: flex;
  align-items: center;
  gap: 6px;
  min-width: 0;
}

.tp-hot-skills-name {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font-size: 13px;
  font-weight: 500;
  line-height: 18px;
  color: var(--dsw-alias-label-primary);
}

.tp-hot-skills-downloads {
  display: inline-flex;
  align-items: center;
  gap: 2px;
  flex: none;
  font-size: 11px;
  line-height: 16px;
  font-variant-numeric: tabular-nums;
  color: var(--dsw-alias-label-tertiary);
}

.tp-hot-skills-desc {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font-size: 11.5px;
  line-height: 16px;
  color: var(--dsw-alias-label-secondary);
}

.tp-hot-skills-badge {
  display: inline-flex;
  align-items: center;
  flex: none;
  height: 20px;
  padding: 0 6px;
  border-radius: 999px;
  font-size: 11px;
  font-weight: 500;
  line-height: 1;
  white-space: nowrap;
}

.tp-hot-skills-badge[data-tone='installed'] {
  color: light-dark(#1f7a4c, #6fd09b);
  background: light-dark(rgba(31, 122, 76, 0.08), rgba(111, 208, 155, 0.14));
}

.tp-hot-skills-badge[data-tone='conflict'] {
  color: light-dark(#946616, #e0bd68);
  background: light-dark(rgba(148, 102, 22, 0.09), rgba(224, 189, 104, 0.14));
}

.tp-hot-skills-badge[data-tone='modified'] {
  color: light-dark(#b45309, #f5b963);
  background: light-dark(rgba(180, 83, 9, 0.09), rgba(245, 185, 99, 0.14));
}

.tp-hot-skills-action {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 3px;
  flex: none;
  height: 24px;
  margin-right: 6px;
  padding: 0 9px;
  border: 1px solid transparent;
  border-radius: 999px;
  font-family: inherit;
  font-size: 11.5px;
  font-weight: 500;
  line-height: 1;
  white-space: nowrap;
  cursor: pointer;
  transition: background-color 140ms ease, border-color 140ms ease, color 140ms ease;
}

.tp-hot-skills-action[data-tone='install'] {
  color: light-dark(#1f2937, #e5e7eb);
  background: light-dark(#ffffff, rgba(255, 255, 255, 0.09));
  border-color: light-dark(rgba(15, 23, 42, 0.12), rgba(255, 255, 255, 0.14));
}

.tp-hot-skills-action[data-tone='install']:hover:not(:disabled) {
  color: light-dark(#1d4ed8, #93c5fd);
  background: light-dark(#eff6ff, rgba(59, 130, 246, 0.18));
  border-color: light-dark(rgba(37, 99, 235, 0.28), rgba(96, 165, 250, 0.34));
}

.tp-hot-skills-action[data-tone='update'] {
  color: light-dark(#1d5fa7, #84bdff);
  background: light-dark(#edf5ff, rgba(59, 130, 246, 0.16));
  border-color: light-dark(rgba(29, 95, 167, 0.18), rgba(132, 189, 255, 0.25));
}

.tp-hot-skills-action[data-tone='update']:hover:not(:disabled) {
  color: light-dark(#1e40af, #bfdbfe);
  background: light-dark(#dbeafe, rgba(59, 130, 246, 0.26));
  border-color: light-dark(rgba(29, 95, 167, 0.3), rgba(132, 189, 255, 0.4));
}

.tp-hot-skills-action:disabled {
  opacity: 0.65;
  cursor: default;
}

.tp-hot-skills-action:focus-visible {
  outline: var(--dsw-focus-ring-width, 2px) solid var(--dsw-focus-ring-color, var(--dsw-alias-state-business-primary));
  outline-offset: 1px;
}

.tp-hot-skills-footer {
  flex: none;
  padding: 5px 6px 6px;
  border-top: 0.5px solid var(--dsw-alias-border-l2);
}

.tp-hot-skills-browse-all {
  display: flex;
  align-items: center;
  justify-content: space-between;
  width: 100%;
  height: 32px;
  padding: 0 8px;
  border: 0;
  border-radius: 8px;
  background: transparent;
  color: var(--dsw-alias-label-secondary);
  font-family: inherit;
  font-size: 12.5px;
  font-weight: 500;
  line-height: 18px;
  cursor: pointer;
  transition: background-color 140ms ease, color 140ms ease;
}

.tp-hot-skills-browse-all:hover {
  background: var(--dsw-alias-interactive-bg-hover);
  color: var(--dsw-alias-label-primary);
}

.tp-hot-skills-browse-all:focus-visible {
  outline: none;
  background: var(--dsw-alias-interactive-bg-hover);
  color: var(--dsw-alias-label-primary);
  box-shadow: inset 0 0 0 1.5px var(--dsw-focus-ring-color, var(--dsw-alias-state-business-primary));
}

@media (prefers-reduced-motion: reduce) {
  .tp-hot-skills-trigger,
  .tp-hot-skills-chevron,
  .tp-hot-skills-refresh,
  .tp-hot-skills-retry,
  .tp-hot-skills-row,
  .tp-hot-skills-action,
  .tp-hot-skills-browse-all {
    transition: none;
  }
  .tp-hot-skills-refresh[data-loading='true'] svg {
    animation: none;
  }
}
`
