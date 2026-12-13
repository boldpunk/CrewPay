// Мини-приложение Telegram: сайт открывается внутри Telegram (кнопка «➕ Добавить рейс» в боте).
// Скрипт Telegram подгружается только там — на обычном сайте ничего лишнего.

export interface TgWebApp {
  initData: string;
  colorScheme: 'light' | 'dark';
  platform: string;
  ready(): void;
  openLink?(url: string): void;
  expand(): void;
  disableVerticalSwipes?(): void;
  setHeaderColor?(color: string): void;
  setBackgroundColor?(color: string): void;
  MainButton: {
    setParams(p: { text?: string; is_visible?: boolean; is_active?: boolean; color?: string; text_color?: string }): void;
    onClick(fn: () => void): void;
    showProgress?(leaveActive?: boolean): void;
    hideProgress?(): void;
  };
  BackButton: { show(): void; hide(): void; onClick(fn: () => void): void };
  HapticFeedback?: {
    impactOccurred(style: 'light' | 'medium' | 'heavy' | 'rigid' | 'soft'): void;
    notificationOccurred(type: 'error' | 'success' | 'warning'): void;
    selectionChanged(): void;
  };
  onEvent?(event: string, fn: () => void): void;
}

declare global {
  interface Window {
    Telegram?: { WebApp?: TgWebApp };
  }
}

/** Открыто из Telegram: ссылка бота содержит ?app=tg, Telegram добавляет #tgWebAppData. */
export function openedInTelegram(): boolean {
  return new URLSearchParams(location.search).get('app') === 'tg' || location.hash.includes('tgWebAppData');
}

export async function loadTelegram(): Promise<TgWebApp | null> {
  if (!openedInTelegram()) return null;
  if (!window.Telegram?.WebApp) {
    await new Promise<void>((resolve) => {
      const s = document.createElement('script');
      s.src = 'https://telegram.org/js/telegram-web-app.js';
      s.onload = () => resolve();
      s.onerror = () => resolve();
      // Плохая связь: не держим экран загрузки дольше нескольких секунд.
      setTimeout(resolve, 6000);
      document.head.appendChild(s);
    });
  }
  const tg = window.Telegram?.WebApp ?? null;
  if (!tg?.initData) return null;
  tg.ready();
  tg.expand();
  // Свайпы по журналу и полям времени не должны сворачивать приложение.
  tg.disableVerticalSwipes?.();
  return tg;
}

let app: TgWebApp | null = null;
export const setTelegram = (t: TgWebApp | null) => (app = t);
export const telegramApp = () => app;

/** Лёгкая вибрация — только внутри Telegram. */
export const haptic = {
  tick: () => app?.HapticFeedback?.selectionChanged(),
  tap: () => app?.HapticFeedback?.impactOccurred('light'),
  ok: () => app?.HapticFeedback?.notificationOccurred('success'),
  error: () => app?.HapticFeedback?.notificationOccurred('error'),
  warn: () => app?.HapticFeedback?.notificationOccurred('warning'),
};
