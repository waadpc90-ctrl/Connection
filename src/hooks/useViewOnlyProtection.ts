import { useCallback, useEffect, useRef, useState } from 'react';

export type PrivacyShieldReason = 'screenshot' | 'blur' | 'hidden' | null;

function isEditableElement(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  const tag = target.tagName;
  return tag === 'INPUT' || tag === 'TEXTAREA' || target.isContentEditable;
}

/**
 * Enforces strict view-only & anti-screenshot protection on parent-facing screens:
 * - Blocks context menus, dragging, copy/cut, Save (Ctrl/Cmd+S), Print (Ctrl/Cmd+P), and View Source (Ctrl/Cmd+U)
 * - Detects screenshot shortcuts (PrintScreen, Win+Shift+S, Cmd+Shift+3/4/5) & DevTools shortcuts, triggering an instant blackout privacy shield
 * - Obscures content immediately when switching apps/tabs or losing focus (blocks Snipping Tool overlays & app-switcher previews)
 */
export function useViewOnlyProtection(enabled: boolean): {
  shieldActive: boolean;
  shieldReason: PrivacyShieldReason;
  dismissShield: () => void;
} {
  const [shieldReason, setShieldReason] = useState<PrivacyShieldReason>(null);
  const autoClearTimerRef = useRef<number | null>(null);

  const clearTimer = useCallback(() => {
    if (autoClearTimerRef.current !== null) {
      window.clearTimeout(autoClearTimerRef.current);
      autoClearTimerRef.current = null;
    }
  }, []);

  const dismissShield = useCallback(() => {
    clearTimer();
    setShieldReason(null);
  }, [clearTimer]);

  const triggerScreenshotShield = useCallback(() => {
    clearTimer();
    setShieldReason('screenshot');
    // Best-effort clipboard wipe if browser permits
    try {
      if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
        void navigator.clipboard.writeText('').catch(() => undefined);
      }
    } catch {
      // Ignore clipboard permission errors
    }
  }, [clearTimer]);

  useEffect(() => {
    if (!enabled || typeof window === 'undefined') {
      setShieldReason(null);
      return;
    }

    const handleContextMenu = (e: MouseEvent) => {
      if (isEditableElement(e.target)) return;
      e.preventDefault();
    };

    const handleDragStart = (e: DragEvent) => {
      e.preventDefault();
    };

    const handleCopyOrCut = (e: ClipboardEvent) => {
      if (isEditableElement(e.target)) return;
      e.preventDefault();
    };

    const handleKeyDown = (e: KeyboardEvent) => {
      const key = (e.key || '').toLowerCase();
      const hasModifier = e.ctrlKey || e.metaKey;

      // PrintScreen key
      if (key === 'printscreen' || e.code === 'PrintScreen') {
        e.preventDefault();
        triggerScreenshotShield();
        return;
      }

      // Windows Snipping Tool (Win+Shift+S / Ctrl+Shift+S) & macOS Screenshot (Cmd+Shift+3/4/5/6)
      if (hasModifier && e.shiftKey && ['s', '3', '4', '5', '6'].includes(key)) {
        e.preventDefault();
        triggerScreenshotShield();
        return;
      }

      // DevTools inspection shortcuts
      if (key === 'f12' || (hasModifier && e.shiftKey && ['i', 'j', 'c'].includes(key))) {
        e.preventDefault();
        triggerScreenshotShield();
        return;
      }

      if (!hasModifier) return;

      // Block Save Page (S), Print/Save PDF (P), View Source (U)
      if (key === 's' || key === 'p' || key === 'u') {
        e.preventDefault();
        if (key === 'p' || key === 's') {
          triggerScreenshotShield();
        }
        return;
      }

      // Block Copy (C) outside form inputs
      if (key === 'c' && !isEditableElement(e.target)) {
        e.preventDefault();
      }
    };

    const handleKeyUp = (e: KeyboardEvent) => {
      const key = (e.key || '').toLowerCase();
      // On Windows, PrintScreen often fires reliably on keyup even when keydown is swallowed by OS
      if (key === 'printscreen' || e.code === 'PrintScreen') {
        e.preventDefault();
        triggerScreenshotShield();
      }
    };

    const handleVisibilityChange = () => {
      if (document.hidden) {
        clearTimer();
        setShieldReason((prev) => (prev === 'screenshot' ? 'screenshot' : 'hidden'));
      } else {
        clearTimer();
        autoClearTimerRef.current = window.setTimeout(() => {
          setShieldReason((prev) => (prev === 'hidden' ? null : prev));
        }, 200);
      }
    };

    const handleWindowBlur = () => {
      clearTimer();
      setShieldReason((prev) => (prev === 'screenshot' ? 'screenshot' : 'blur'));
    };

    const handleWindowFocus = () => {
      clearTimer();
      autoClearTimerRef.current = window.setTimeout(() => {
        setShieldReason((prev) => (prev === 'blur' || prev === 'hidden' ? null : prev));
      }, 140);
    };

    const handleBeforePrint = () => {
      triggerScreenshotShield();
    };

    document.addEventListener('contextmenu', handleContextMenu);
    document.addEventListener('dragstart', handleDragStart);
    document.addEventListener('copy', handleCopyOrCut);
    document.addEventListener('cut', handleCopyOrCut);
    document.addEventListener('visibilitychange', handleVisibilityChange);
    window.addEventListener('keydown', handleKeyDown, { capture: true });
    window.addEventListener('keyup', handleKeyUp, { capture: true });
    window.addEventListener('blur', handleWindowBlur);
    window.addEventListener('focus', handleWindowFocus);
    window.addEventListener('beforeprint', handleBeforePrint);

    return () => {
      clearTimer();
      document.removeEventListener('contextmenu', handleContextMenu);
      document.removeEventListener('dragstart', handleDragStart);
      document.removeEventListener('copy', handleCopyOrCut);
      document.removeEventListener('cut', handleCopyOrCut);
      document.removeEventListener('visibilitychange', handleVisibilityChange);
      window.removeEventListener('keydown', handleKeyDown, { capture: true });
      window.removeEventListener('keyup', handleKeyUp, { capture: true });
      window.removeEventListener('blur', handleWindowBlur);
      window.removeEventListener('focus', handleWindowFocus);
      window.removeEventListener('beforeprint', handleBeforePrint);
    };
  }, [enabled, clearTimer, triggerScreenshotShield]);

  return {
    shieldActive: enabled && shieldReason !== null,
    shieldReason,
    dismissShield,
  };
}
