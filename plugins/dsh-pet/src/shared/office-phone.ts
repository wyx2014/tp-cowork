import { injectChatCss } from './chat/styles.ts';
import { isBareKey, type HotkeyEvent } from './hotkey.ts';

export const PHONE_HOTKEY_HINT = 'C 键';
export const isPhoneHotkey = (e: HotkeyEvent & { repeat?: boolean; isComposing?: boolean }): boolean =>
  !e.repeat && !e.isComposing && isBareKey(e, 'c');

type PhoneStatus = 'idle' | 'dialing' | 'dialed' | 'hanging-up';
type PhoneResult = { ok: boolean; status?: PhoneStatus; message?: string };
type PhoneAction = { action: 'dial'; target: string } | { action: 'hangup' };
type PhoneState = { status: PhoneStatus; message: string };
interface PhoneAnchor {
  x: number;
  y: number;
  clamp?: { x: number; y: number; w: number; h: number };
  onClose?: () => void;
}

const labels: Record<PhoneStatus, string> = {
  idle: '打电话',
  dialing: '拨打中…',
  dialed: '挂断',
  'hanging-up': '挂断中…',
};

/** The host owns phone state. Closing the input leaves an explicitly submitted command in progress. */
export function createOfficePhone(url: string) {
  let state: PhoneState = { status: 'idle', message: '' };
  let active = false;
  let sequence = 0;
  let refreshTimer: ReturnType<typeof setTimeout> | undefined;
  let dialog: { close: () => void; focus: () => void; update: () => void } | undefined;

  async function request(action?: PhoneAction): Promise<PhoneResult> {
    const res = await fetch(url, {
      cache: 'no-store',
      ...(action
        ? { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(action) }
        : {}),
    });
    if (!res.ok) throw new Error('办公电话暂不可用。');
    return (await res.json()) as PhoneResult;
  }

  const refresh = async (): Promise<void> => {
    if (active) return;
    clearTimeout(refreshTimer);
    const id = ++sequence;
    try {
      const result = await request();
      if (sequence !== id) return;
      state = { status: result.status ?? 'idle', message: result.message ?? state.message };
    } catch {
      if (sequence !== id) return;
      state = { ...state, message: '暂时无法获取电话状态。' };
    }
    updateDialog();
  };

  function updateDialog(): void {
    dialog?.update();
    clearTimeout(refreshTimer);
    if (!active && dialog && (state.status === 'dialing' || state.status === 'hanging-up')) {
      refreshTimer = setTimeout(() => void refresh(), 1000);
    }
  }

  const submit = async (action: PhoneAction): Promise<void> => {
    if (active || state.status === 'dialing' || state.status === 'hanging-up') return;
    const previous = state.status;
    active = true;
    sequence += 1;
    state = { status: action.action === 'dial' ? 'dialing' : 'hanging-up', message: '' };
    updateDialog();
    try {
      const result = await request(action);
      state = { status: result.status ?? previous, message: result.message ?? '' };
    } catch {
      state = { status: previous, message: '未收到话机结果，请先查看话机状态，避免重复拨号。' };
    } finally {
      active = false;
      updateDialog();
    }
  };

  function open({ x, y, clamp, onClose }: PhoneAnchor): void {
    if (dialog) {
      dialog.focus();
      return;
    }
    injectChatCss();
    const form = document.createElement('form');
    form.className = 'dsh-pet-chat dsh-pet-phone';
    form.setAttribute('role', 'dialog');
    form.setAttribute('aria-label', '办公电话');
    const input = document.createElement('input');
    input.className = 'dsh-pet-chat-input';
    input.placeholder = '输入打给谁';
    input.setAttribute('aria-label', '输入打给谁');
    input.maxLength = 254;
    input.autocomplete = 'off';
    const hint = document.createElement('div');
    hint.className = 'dsh-pet-phone-status';
    hint.setAttribute('role', 'status');
    const actions = document.createElement('div');
    actions.className = 'dsh-pet-phone-actions';
    const cancel = document.createElement('button');
    cancel.type = 'button';
    cancel.textContent = '关闭';
    const action = document.createElement('button');
    action.type = 'submit';
    action.className = 'dsh-pet-phone-action';
    actions.append(cancel, action);
    form.append(input, hint, actions);
    const bounds = clamp ?? { x: 0, y: 0, w: window.innerWidth, h: window.innerHeight };
    form.style.width = Math.max(0, Math.min(256, bounds.w - 8)) + 'px';
    document.body.append(form);

    const update = (): void => {
      const busy = state.status === 'dialing' || state.status === 'hanging-up';
      input.hidden = state.status === 'dialed' || state.status === 'hanging-up';
      input.required = !input.hidden;
      input.readOnly = busy;
      action.disabled = busy || (state.status === 'idle' && !input.value.trim());
      action.textContent = labels[state.status];
      action.dataset.hangup = String(state.status === 'dialed');
      hint.textContent = state.message || (state.status === 'idle' ? '姓名、邮箱或办公分机号' : '');
      const rect = form.getBoundingClientRect();
      form.style.left = Math.max(bounds.x + 4, Math.min(x, bounds.x + bounds.w - rect.width - 4)) + 'px';
      form.style.top = Math.max(bounds.y + 4, Math.min(y, bounds.y + bounds.h - rect.height - 4)) + 'px';
    };
    const listeners = new AbortController();
    const options = { capture: true, signal: listeners.signal };
    const close = (): void => {
      listeners.abort();
      clearTimeout(refreshTimer);
      dialog = undefined;
      form.remove();
      onClose?.();
    };
    form.addEventListener('submit', (event) => {
      event.preventDefault();
      const target = input.value.trim();
      if (state.status === 'dialed') void submit({ action: 'hangup' });
      else if (state.status === 'idle' && target) void submit({ action: 'dial', target });
    });
    input.addEventListener('input', update);
    input.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' && (e.repeat || e.isComposing || e.keyCode === 229)) e.preventDefault();
    });
    cancel.addEventListener('click', close);
    document.addEventListener(
      'keydown',
      (e) => {
        if (e.key === 'Escape') close();
      },
      options,
    );
    document.addEventListener(
      'mousedown',
      (e) => {
        if (!form.contains(e.target as Node)) close();
      },
      options,
    );
    dialog = { close, focus: () => (input.hidden ? cancel : input).focus(), update };
    update();
    dialog.focus();
    void refresh();
  }

  return {
    label: (): string => labels[state.status],
    refresh,
    open,
    close: (): void => dialog?.close(),
    hangup: (): void => {
      if (state.status === 'dialed') void submit({ action: 'hangup' });
    },
  };
}
