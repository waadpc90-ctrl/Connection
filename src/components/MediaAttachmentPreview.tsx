import { useEffect, useRef, useState } from 'react';
import { doc, getDoc } from 'firebase/firestore';
import { Download, ImageIcon, X, ZoomIn } from 'lucide-react';
import { db } from '../lib/firebase';
import { MediaAttachmentDoc } from '../types/wisaal';

interface MediaAttachmentPreviewProps {
  scope: 'stage' | 'pass';
  scopeToken: string;
  mediaId: string;
  caption?: string;
  darkSurface?: boolean;
  /** View-only mode for parents: renders via watermarked canvas with no download or saveable <img> */
  viewOnly?: boolean;
  /** Optional preloaded data URL (used in demo previews without Firestore fetch) */
  inlineDataUrl?: string;
}

const mediaCache = new Map<string, { dataUrl: string; caption: string }>();

export function evictMediaFromCache(
  scope: 'stage' | 'pass',
  scopeToken: string,
  mediaId: string
): void {
  mediaCache.delete(`${scope}:${scopeToken}:${mediaId}`);
}

/**
 * Renders an image onto a non-saveable canvas with subtle embedded view-only watermarks.
 * Prevents mobile browsers from showing "Save Image" on long-press and discourages screen captures.
 */
function ProtectedImageCanvas({
  dataUrl,
  className,
}: {
  dataUrl: string;
  className?: string;
}) {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas || !dataUrl) return;
    let active = true;

    const img = new Image();
    img.onload = () => {
      if (!active) return;
      const w = img.naturalWidth || img.width || 600;
      const h = img.naturalHeight || img.height || 400;
      canvas.width = w;
      canvas.height = h;
      const ctx = canvas.getContext('2d');
      if (!ctx) return;

      ctx.clearRect(0, 0, w, h);
      ctx.drawImage(img, 0, 0, w, h);

      // Subtle repeating diagonal watermark baked directly into rendered pixels
      ctx.save();
      ctx.translate(w / 2, h / 2);
      ctx.rotate(-Math.PI / 7);
      const fontSize = Math.max(14, Math.round(Math.min(w, h) * 0.042));
      ctx.font = `600 ${fontSize}px "IBM Plex Sans Arabic", sans-serif`;
      ctx.fillStyle = 'rgba(255, 255, 255, 0.22)';
      ctx.strokeStyle = 'rgba(15, 23, 42, 0.16)';
      ctx.lineWidth = Math.max(1, fontSize * 0.06);
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';

      const stamp = 'منصة التجميع · للعرض فقط';
      const stepY = Math.max(90, fontSize * 4.2);
      const stepX = Math.max(240, fontSize * 11);
      for (let y = -h; y <= h; y += stepY) {
        for (let x = -w; x <= w; x += stepX) {
          ctx.strokeText(stamp, x, y);
          ctx.fillText(stamp, x, y);
        }
      }
      ctx.restore();
    };
    img.src = dataUrl;

    return () => {
      active = false;
    };
  }, [dataUrl]);

  return (
    <canvas
      ref={canvasRef}
      onContextMenu={(e) => e.preventDefault()}
      onDragStart={(e) => e.preventDefault()}
      className={`pointer-events-none select-none ${className || ''}`}
      aria-label="صورة للعرض فقط"
    />
  );
}

export function MediaAttachmentPreview({
  scope,
  scopeToken,
  mediaId,
  caption,
  darkSurface = false,
  viewOnly = false,
  inlineDataUrl,
}: MediaAttachmentPreviewProps) {
  const cacheKey = `${scope}:${scopeToken}:${mediaId}`;
  const [dataUrl, setDataUrl] = useState<string | null>(() => {
    if (inlineDataUrl) return inlineDataUrl;
    return mediaCache.get(cacheKey)?.dataUrl ?? null;
  });
  const [resolvedCaption, setResolvedCaption] = useState<string>(
    () => caption || mediaCache.get(cacheKey)?.caption || ''
  );
  const [loading, setLoading] = useState<boolean>(() => !inlineDataUrl && !mediaCache.has(cacheKey));
  const [failed, setFailed] = useState<boolean>(false);
  const [lightboxOpen, setLightboxOpen] = useState<boolean>(false);

  useEffect(() => {
    if (inlineDataUrl) {
      setDataUrl(inlineDataUrl);
      setLoading(false);
      setFailed(false);
      return;
    }

    const cached = mediaCache.get(cacheKey);
    if (cached) {
      setDataUrl(cached.dataUrl);
      if (!caption && cached.caption) setResolvedCaption(cached.caption);
      setLoading(false);
      setFailed(false);
      return;
    }

    if (!scopeToken || !mediaId) {
      setLoading(false);
      setFailed(true);
      return;
    }

    let cancelled = false;
    setLoading(true);
    setFailed(false);

    const parentCollection = scope === 'stage' ? 'stagePortals' : 'passes';
    getDoc(doc(db, parentCollection, scopeToken, 'media', mediaId))
      .then((snap) => {
        if (cancelled) return;
        if (!snap.exists()) {
          setFailed(true);
          setLoading(false);
          return;
        }
        const docData = snap.data() as MediaAttachmentDoc;
        if (
          typeof docData.dataUrl === 'string' &&
          /^data:image\/(jpeg|png|webp);base64,/.test(docData.dataUrl)
        ) {
          mediaCache.set(cacheKey, {
            dataUrl: docData.dataUrl,
            caption: docData.caption || '',
          });
          setDataUrl(docData.dataUrl);
          if (!caption && docData.caption) {
            setResolvedCaption(docData.caption);
          }
        } else {
          setFailed(true);
        }
        setLoading(false);
      })
      .catch(() => {
        if (!cancelled) {
          setFailed(true);
          setLoading(false);
        }
      });

    return () => {
      cancelled = true;
    };
  }, [cacheKey, scope, scopeToken, mediaId, caption, inlineDataUrl]);

  useEffect(() => {
    if (!lightboxOpen) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setLightboxOpen(false);
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [lightboxOpen]);

  if (loading) {
    return (
      <div
        className={`mt-3 h-40 w-full max-w-md rounded-xl animate-pulse flex items-center justify-center border ${
          darkSurface
            ? 'bg-white/10 border-white/15 text-white/60'
            : 'bg-slate-100 border-slate-200 text-slate-400'
        }`}
      >
        <ImageIcon className="w-5 h-5" />
      </div>
    );
  }

  if (failed || !dataUrl) {
    return null;
  }

  const displayCaption = caption || resolvedCaption;

  return (
    <>
      <div className="mt-3 max-w-md">
        <button
          type="button"
          onClick={() => setLightboxOpen(true)}
          onContextMenu={viewOnly ? (e) => e.preventDefault() : undefined}
          className={`group relative block w-full overflow-hidden rounded-xl border text-right transition-colors ${
            darkSurface
              ? 'border-white/20 bg-black/20 hover:border-white/40'
              : 'border-slate-200 bg-slate-50 hover:border-emerald-600/50'
          }`}
        >
          {viewOnly ? (
            <ProtectedImageCanvas
              dataUrl={dataUrl}
              className="w-full max-h-64 object-cover block"
            />
          ) : (
            <img
              src={dataUrl}
              alt={displayCaption || 'صورة مرفقة من المدرسة'}
              className="w-full max-h-64 object-cover"
            />
          )}
          {viewOnly && (
            <div
              className="absolute inset-0 z-10"
              aria-hidden="true"
              onContextMenu={(e) => e.preventDefault()}
            />
          )}
          <div className="absolute bottom-2.5 left-2.5 z-20 inline-flex items-center gap-1.5 px-2.5 py-1 rounded-lg bg-slate-950/75 text-white text-[11px] font-medium backdrop-blur-xs">
            <ZoomIn className="w-3.5 h-3.5" />
            <span>تكبير للعرض</span>
          </div>
        </button>

        {displayCaption && (
          <p
            className={`text-xs mt-1.5 leading-snug ${
              darkSurface ? 'text-slate-200/90' : 'text-slate-500'
            }`}
          >
            {displayCaption}
          </p>
        )}
      </div>

      {/* Full-Screen Lightbox Viewer */}
      {lightboxOpen && (
        <div
          className={`fixed inset-0 z-50 bg-slate-950/90 backdrop-blur-xs flex flex-col items-center justify-center p-4 sm:p-8 ${
            viewOnly ? 'parent-view-only' : ''
          }`}
          onClick={() => setLightboxOpen(false)}
          onContextMenu={viewOnly ? (e) => e.preventDefault() : undefined}
          role="dialog"
          aria-modal="true"
          aria-label="عرض الصورة المرفقة"
        >
          <div
            className="w-full max-w-4xl flex items-center justify-between gap-3 mb-3 text-white"
            onClick={(e) => e.stopPropagation()}
          >
            <p className="text-sm font-medium truncate">
              {displayCaption || 'صورة مرفقة من إدارة المدرسة'}
            </p>
            <div className="flex items-center gap-2 shrink-0">
              {!viewOnly && (
                <a
                  href={dataUrl}
                  download={`tajmee-attachment-${mediaId}.jpg`}
                  className="inline-flex items-center gap-1.5 px-3.5 py-2 text-xs font-semibold text-slate-900 bg-white hover:bg-slate-100 rounded-lg transition-colors whitespace-nowrap"
                >
                  <Download className="w-3.5 h-3.5" />
                  <span>تحميل الصورة</span>
                </a>
              )}
              <button
                type="button"
                onClick={() => setLightboxOpen(false)}
                className="p-2 text-white/80 hover:text-white hover:bg-white/10 rounded-lg transition-colors"
                aria-label="إغلاق"
              >
                <X className="w-5 h-5" />
              </button>
            </div>
          </div>

          <div
            className="relative max-w-4xl max-h-[82vh] overflow-auto rounded-xl border border-white/15 bg-black/40 p-1"
            onClick={(e) => e.stopPropagation()}
            onContextMenu={viewOnly ? (e) => e.preventDefault() : undefined}
          >
            {viewOnly ? (
              <ProtectedImageCanvas
                dataUrl={dataUrl}
                className="max-w-full max-h-[78vh] w-auto h-auto mx-auto rounded-lg block"
              />
            ) : (
              <img
                src={dataUrl}
                alt={displayCaption || 'صورة مرفقة من المدرسة'}
                className="max-w-full max-h-[78vh] w-auto h-auto mx-auto rounded-lg object-contain"
              />
            )}
            {viewOnly && (
              <div
                className="absolute inset-0 z-10"
                aria-hidden="true"
                onContextMenu={(e) => e.preventDefault()}
              />
            )}
          </div>
        </div>
      )}
    </>
  );
}
