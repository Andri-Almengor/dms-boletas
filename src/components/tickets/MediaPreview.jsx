import React, { useEffect, useMemo, useRef, useState } from 'react';
import { useAuth } from '../../AuthContext';
import Icon from '../common/Icon';
import {
  requestTicketProtectedSource,
  ticketMediaPreviewSource,
  TICKET_CARD_THUMBNAIL_WIDTH,
} from '../../services/ticketMediaSource';
import { evidenceMediaKind } from '../../utils/evidenceMedia';

export default function MediaPreview({
  boletaUid,
  evidenceId,
  fileId,
  kind = 'evidence',
  directUrl,
  mimeType,
  mediaKind,
  alt,
  onOpen,
}) {
  const { sessionToken } = useAuth();
  const hostRef = useRef(null);
  const [nearViewport, setNearViewport] = useState(false);
  const [phase, setPhase] = useState('direct');
  const [protectedSource, setProtectedSource] = useState('');
  const [loading, setLoading] = useState(false);
  const [imageLoaded, setImageLoaded] = useState(false);
  const [error, setError] = useState('');
  const [retryCount, setRetryCount] = useState(0);

  const mediaKindHint = String(mediaKind || '').toLowerCase();
  const knownKind = mediaKindHint.includes('video')
    ? 'video'
    : (mediaKindHint.includes('imagen') || mediaKindHint.includes('image'))
      ? 'image'
      : evidenceMediaKind({ mimeType, name: alt });
  const previewSource = useMemo(() => ticketMediaPreviewSource({
    directUrl,
    fileId,
    mimeType,
    mediaKind,
    alt,
    kind,
    width: kind === 'evidence' ? TICKET_CARD_THUMBNAIL_WIDTH : 1200,
  }), [directUrl, fileId, mimeType, mediaKind, alt, kind]);
  const canRequestProtected = Boolean(evidenceId || fileId || kind === 'signature');
  const canRequestThumbnail = knownKind === 'image' && kind === 'evidence' && Boolean(evidenceId);
  const initialPhase = knownKind === 'image' && previewSource ? 'direct'
    : canRequestThumbnail ? 'thumbnail' : 'original';
  const imageSource = (nearViewport || imageLoaded) && !error
    ? (phase === 'direct' ? previewSource : protectedSource) : '';
  const fullSource = phase === 'original' && !error ? protectedSource : '';

  useEffect(() => {
    const node = hostRef.current;
    if (!node) return undefined;
    if (typeof IntersectionObserver !== 'function') {
      setNearViewport(true);
      return undefined;
    }

    const observer = new IntersectionObserver((entries) => {
      setNearViewport(entries.some((entry) => entry.isIntersecting));
    }, { rootMargin: '300px 0px' });
    observer.observe(node);
    return () => observer.disconnect();
  }, [boletaUid, evidenceId, fileId, kind]);

  useEffect(() => {
    setPhase(initialPhase);
    setProtectedSource('');
    setImageLoaded(false);
    setLoading(false);
    setError('');
    setRetryCount(0);
  }, [boletaUid, evidenceId, fileId, kind, sessionToken, initialPhase, previewSource]);

  // The browser does not receive any image src (including a Drive thumbnail)
  // until this card intersects the loading margin. Protected requests reuse the
  // shared queue. Full images are not warmed by hover/focus over the gallery.
  useEffect(() => {
    if (!nearViewport || phase === 'direct' || protectedSource || error) return undefined;
    if (!canRequestProtected) {
      if (previewSource) setProtectedSource(previewSource);
      else setError('El registro no tiene un archivo disponible.');
      return undefined;
    }

    const controller = new AbortController();
    setLoading(true);
    setError('');
    setProtectedSource('');
    setImageLoaded(false);
    requestTicketProtectedSource({
      boletaUid,
      evidenceId,
      fileId,
      kind,
      sessionToken,
    }, {
      signal: controller.signal,
      priority: 10,
      force: retryCount > 0,
      variant: phase,
    }).then((resolved) => {
      if (!controller.signal.aborted) {
        setLoading(false);
        setProtectedSource(resolved);
      }
    }).catch((requestError) => {
      if (controller.signal.aborted || requestError?.name === 'AbortError') return;
      if (phase === 'thumbnail') setPhase('original');
      else setError(requestError.message || 'No se pudo cargar el archivo.');
    }).finally(() => {
      if (!controller.signal.aborted) setLoading(false);
    });
    return () => controller.abort();
  }, [nearViewport, phase, retryCount, boletaUid, evidenceId, fileId, kind, sessionToken, canRequestProtected, previewSource, protectedSource, error]);

  function handleImageError() {
    setImageLoaded(false);
    setProtectedSource('');
    if (phase === 'direct' && canRequestProtected) setPhase(canRequestThumbnail ? 'thumbnail' : 'original');
    else if (phase === 'thumbnail') setPhase('original');
    else setError('No se pudo mostrar la imagen.');
  }

  function retry() {
    setError('');
    setImageLoaded(false);
    setProtectedSource('');
    setPhase(canRequestThumbnail ? 'thumbnail' : 'original');
    setRetryCount((count) => count + 1);
  }

  function openImage() {
    onOpen?.({
      previewSource: imageLoaded ? imageSource : '',
      fullSource: imageLoaded ? fullSource : '',
      evidenceId,
      fileId,
      kind,
      directUrl,
      mimeType,
      mediaKind,
      alt,
    });
  }

  const isImage = knownKind === 'image';
  const waiting = !error && (!nearViewport || !imageSource || (isImage && !imageLoaded));
  return (
    <div ref={hostRef} className={`media-preview-host${isImage ? ' media-preview-host--image' : ''}`}>
      {!nearViewport && !imageSource && !fullSource && <div className="media-loading media-loading--deferred"><Icon name={knownKind === 'video' ? 'videocam' : isImage ? 'image' : 'description'} /> <span>Vista previa</span></div>}
      {nearViewport && !error && (isImage ? !imageSource : !fullSource) && <div className="media-loading" role="status"><Icon name="progress_activity" /> Cargando...</div>}
      {nearViewport && error && <div className="media-error"><Icon name="broken_image" /> <span>{error}</span>{canRequestProtected && <button type="button" onClick={retry}>Reintentar</button>}{isImage && canRequestProtected && onOpen && <button type="button" onClick={openImage}>Abrir original</button>}</div>}

      {fullSource && knownKind === 'video' && (
        <div className="media-preview-video">
          <video src={fullSource} controls preload="metadata" playsInline aria-label={alt || 'Video de evidencia'} />
          {loading && <span className="media-preview-button__loading"><Icon name="progress_activity" /></span>}
        </div>
      )}

      {fullSource && knownKind !== 'video' && !isImage && (
        <a className="evidence-file-link" href={fullSource} target="_blank" rel="noreferrer"><Icon name="description" /> Abrir archivo</a>
      )}

      {imageSource && isImage && (
        <button
          className="media-preview-button"
          type="button"
          onClick={openImage}
          aria-label={`Abrir ${alt || 'evidencia'}`}
        >
          <img
            key={imageSource}
            src={imageSource}
            alt={alt || 'Evidencia'}
            loading="lazy"
            decoding="async"
            referrerPolicy="no-referrer"
            onLoad={() => setImageLoaded(true)}
            onError={handleImageError}
          />
          {waiting && <span className="media-preview-button__loading"><Icon name="progress_activity" /></span>}
        </button>
      )}
    </div>
  );
}
