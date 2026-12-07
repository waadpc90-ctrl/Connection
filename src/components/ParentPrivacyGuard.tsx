import { useMemo } from 'react';
import { EyeOff, ShieldAlert } from 'lucide-react';
import type { PrivacyShieldReason } from '../hooks/useViewOnlyProtection';

interface ParentPrivacyGuardProps {
  enabled: boolean;
  shieldActive: boolean;
  shieldReason: PrivacyShieldReason;
  onDismiss: () => void;
  watermarkLabel?: string;
}

/**
 * Renders two protective layers on parent-facing screens:
 * 1) A subtle, repeating diagonal view-only watermark that stays readable while deterring leaks.
 * 2) An instant blackout privacy curtain whenever screenshot shortcuts, snipping tools, or app switching occur.
 */
export function ParentPrivacyGuard({
  enabled,
  shieldActive,
  shieldReason,
  onDismiss,
  watermarkLabel,
}: ParentPrivacyGuardProps) {
  const watermarkText = useMemo(() => {
    const cleanLabel = (watermarkLabel || '').trim();
    const today = new Date().toISOString().slice(0, 10);
    return cleanLabel
      ? `منصة التجميع · للعرض فقط · ${cleanLabel} · ${today}`
      : `منصة التجميع · للعرض فقط · ${today}`;
  }, [watermarkLabel]);

  const tileRows = useMemo(() => Array.from({ length: 18 }, (_, i) => i), []);

  if (!enabled) return null;

  return (
    <>
      {/* Subtle diagonal anti-leak watermark overlay */}
      <div
        aria-hidden="true"
        className="no-print pointer-events-none fixed inset-0 z-30 overflow-hidden select-none"
      >
        <div className="w-[160vw] h-[160vh] -mr-[30vw] -mt-[20vh] flex flex-col justify-around -rotate-24 opacity-[0.045]">
          {tileRows.map((row) => (
            <div
              key={row}
              className="flex items-center justify-around gap-10 whitespace-nowrap text-xs font-bold tracking-wide text-slate-900"
            >
              <span>{watermarkText}</span>
              <span>{watermarkText}</span>
              <span>{watermarkText}</span>
            </div>
          ))}
        </div>
      </div>

      {/* Instant Blackout Privacy Curtain */}
      {shieldActive && (
        <div
          role="dialog"
          aria-modal="true"
          aria-label="حماية الخصوصية"
          onClick={onDismiss}
          onContextMenu={(e) => e.preventDefault()}
          className="fixed inset-0 z-[100] bg-slate-950/98 backdrop-blur-2xl flex flex-col items-center justify-center p-6 text-center text-white select-none"
        >
          <div className="max-w-sm w-full space-y-4">
            <div className="w-14 h-14 rounded-2xl bg-rose-500/15 border border-rose-400/30 text-rose-300 flex items-center justify-center mx-auto">
              {shieldReason === 'screenshot' ? (
                <ShieldAlert className="w-7 h-7" />
              ) : (
                <EyeOff className="w-7 h-7" />
              )}
            </div>

            <div className="space-y-1.5">
              <h2 className="font-display text-lg font-bold text-white">
                {shieldReason === 'screenshot'
                  ? 'تصوير الشاشة والحفظ غير مسموح'
                  : 'تم إخفاء المحتوى لحماية الخصوصية'}
              </h2>
              <p className="text-xs text-slate-300 leading-relaxed">
                {shieldReason === 'screenshot'
                  ? 'واجهة أولياء الأمور في منصة التجميع مخصصة للعرض فقط حفاظاً على خصوصية الطلبة وبيانات المدرسة.'
                  : 'تم تفعيل غطاء الحماية تلقائياً أثناء مغادرة النافذة. اضغط للمتابعة.'}
              </p>
            </div>

            <button
              type="button"
              onClick={onDismiss}
              className="inline-flex items-center justify-center px-5 py-2.5 text-xs font-semibold text-slate-950 bg-white hover:bg-slate-100 rounded-xl transition-colors"
            >
              متابعة العرض
            </button>
          </div>
        </div>
      )}
    </>
  );
}
