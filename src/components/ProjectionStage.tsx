import {
  Component,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type CSSProperties,
  type ReactNode,
} from "react";
import {
  PowerPointViewer,
  type PowerPointViewerHandle,
} from "pptx-react-viewer";
import type { ProjectionState } from "../../shared/types";
import { clampImageZoom, isUltraWideOutput } from "../../shared/types";

type Props = {
  state: ProjectionState;
  preview?: boolean;
  /** Renders a preview on a full-size virtual output canvas before scaling it
   * down. This preserves the exact browser line wrapping of the projector. */
  faithfulPreview?: boolean;
  onPresentationSlideCount?: (count: number) => void;
  onPresentationSlideChange?: (index: number) => void;
  onVideoMetadata?: (duration: number) => void;
  onVideoTime?: (time: number) => void;
  onVideoEnded?: () => void;
};

/**
 * A small DOM preview normally lays text out at a tiny font size. Font hinting
 * and fixed-pixel decorations can then produce different line breaks from the
 * real projection. This wrapper lays out the stage at the output's native CSS
 * size and scales the finished canvas down only after layout.
 */
export function ProjectionPreview(props: Omit<Props, "preview" | "faithfulPreview">) {
  const hostRef = useRef<HTMLDivElement>(null);
  const [scale, setScale] = useState(1);
  const viewport = props.state.outputViewport ?? { width: 1920, height: 1080 };

  useLayoutEffect(() => {
    const host = hostRef.current;
    if (!host) return;
    const measure = () => {
      const next = Math.max(
        0.01,
        Math.min(
          host.clientWidth / Math.max(1, viewport.width),
          host.clientHeight / Math.max(1, viewport.height),
        ),
      );
      setScale((current) => (Math.abs(current - next) > 0.001 ? next : current));
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(host);
    return () => observer.disconnect();
  }, [viewport.width, viewport.height]);

  return (
    <div className="faithful-preview-host" ref={hostRef}>
      <div
        className="faithful-preview-canvas"
        style={{
          width: viewport.width,
          height: viewport.height,
          transform: `translate(-50%, -50%) scale(${scale})`,
        }}
      >
        <ProjectionStage {...props} preview faithfulPreview />
      </div>
    </div>
  );
}

class PresentationErrorBoundary extends Component<
  { children: ReactNode; fallback: ReactNode },
  { failed: boolean }
> {
  state = { failed: false };

  static getDerivedStateFromError() {
    return { failed: true };
  }

  componentDidCatch(error: unknown) {
    console.error("No se pudo representar la presentación", error);
  }

  render() {
    return this.state.failed ? this.props.fallback : this.props.children;
  }
}

const forceUppercaseHtml = (html: string) =>
  html.replace(/(^|>)([^<]+)(?=<|$)/g, (_match, prefix: string, text: string) =>
    `${prefix}${text.toLocaleUpperCase("es-AR")}`,
  );

// El tamaño de Biblia y canciones se mueve dentro de un rango fijo alrededor
// del tamaño normal (Ajustes › Texto en pantalla): así se aprovecha la
// pantalla sin que un texto corto quede gigante al lado de uno largo.
// La cita bíblica reserva 2 veces su tamaño de alto + 0,55 de separación
// (REFERENCE_RESERVE = 2.55 en shared/textFit.ts).
const BIBLE_REFERENCE_HEIGHT_SCALE = 2;
const BIBLE_REFERENCE_GAP_SCALE = 0.55;

// Stable song sizing used to remeasure every stanza on every click.  That
// means a song with 12 parts could force 144 synchronous DOM layouts per
// projection (12 binary-search steps × 12 stanzas), and the live preview can
// request the same work too.  Keep the result in output-relative pixels so it
// can be reused by the projector and its scaled previews alike.
const songFitCache = new Map<string, number>();
const MAX_SONG_FIT_CACHE_ENTRIES = 80;

function rememberSongFit(key: string, fontSizeAtScaleOne: number) {
  if (songFitCache.has(key)) songFitCache.delete(key);
  songFitCache.set(key, fontSizeAtScaleOne);
  if (songFitCache.size > MAX_SONG_FIT_CACHE_ENTRIES) {
    const oldest = songFitCache.keys().next().value;
    if (oldest) songFitCache.delete(oldest);
  }
}

export function ProjectionStage({
  state,
  preview = false,
  faithfulPreview = false,
  onPresentationSlideCount,
  onPresentationSlideChange,
  onVideoMetadata,
  onVideoTime,
  onVideoEnded,
}: Props) {
  const outputViewport = state.outputViewport ?? {
    width: 1920,
    height: 1080,
    scaleFactor: 1,
  };
  const [now, setNow] = useState(Date.now());
  const [previousUrl, setPreviousUrl] = useState<string | null>(null);
  const [currentUrl, setCurrentUrl] = useState<string | null>(
    state.background.url,
  );
  // Library backgrounds fill the complete output. A video started from a
  // meeting is content, however, so it must retain its original proportion.
  // On ultra-wide outputs (LED 3:1) a 16:9 background would be visibly
  // stretched by "fill", so it is cropped to cover the canvas instead. Normal
  // 16:9 / 16:10 / 4:3 outputs keep their original behaviour.
  const requestedMediaFit =
    state.background.kind === "video" && !state.video.loop
      ? "contain"
      : isUltraWideOutput(outputViewport)
        ? "cover"
        : "fill";
  const [previousMediaFit, setPreviousMediaFit] = useState<
    "cover" | "contain" | "fill"
  >("fill");
  const oldUrl = useRef(state.background.url);
  const oldMediaFit = useRef<"cover" | "contain" | "fill">(
    requestedMediaFit,
  );
  const textRef = useRef<HTMLDivElement>(null);
  const [fitTextSize, setFitTextSize] = useState(state.text.fontSize);
  const [contentScale, setContentScale] = useState(preview ? 0.2 : 1);
  const [bibleFit, setBibleFit] = useState({
    referenceScale: 1,
    horizontalMargin: state.bibleStyle.horizontalMargin,
    verticalMargin: state.bibleStyle.verticalMargin,
  });
  const fontFamily =
    state.text.fontFamily === "Inter"
      ? "Inter, ui-sans-serif, system-ui, sans-serif"
      : state.text.fontFamily;
  useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), 250);
    return () => window.clearInterval(timer);
  }, []);
  const remaining = Math.max(0, state.timer.remaining - (state.timer.running ? Math.floor((now - state.timer.startedAt) / 1000) : 0));
  const clock = new Date(now).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });

  useEffect(() => {
    if (state.background.url === oldUrl.current) return;
    setPreviousUrl(oldUrl.current);
    setPreviousMediaFit(oldMediaFit.current);
    setCurrentUrl(state.background.url);
    oldUrl.current = state.background.url;
    oldMediaFit.current = requestedMediaFit;
    const timer = window.setTimeout(() => setPreviousUrl(null), 550);
    return () => window.clearTimeout(timer);
  }, [state.background.url, requestedMediaFit]);

  useEffect(() => {
    const element = textRef.current;
    // Lyrics and Bible passages need measured safe-area fitting. Announcements
    // instead use their own chosen panel geometry (center, top, lower third,
    // etc.), so fitting them here would overwrite that geometry.
    const isProjectableText =
      state.text.visible &&
      (state.text.kind === "biblia" || state.text.kind === "canto");
    if (!element || !isProjectableText) {
      setFitTextSize(state.text.fontSize);
      return;
    }
    const measure = () => {
      const host = element.parentElement;
      // A floating output window can be resized while no physical projector
      // is attached. Scale its content against the configured output canvas
      // too, so it remains a faithful, uncropped representation of the real
      // projection at every window size.
      const scale = host
        ? Math.max(
            0.01,
            Math.min(
              host.clientWidth / outputViewport.width,
              host.clientHeight / outputViewport.height,
            ),
          )
        : 1;
      const requestedSize = Math.max(4 * scale, state.text.fontSize * scale);
      setContentScale((current) =>
        Math.abs(current - scale) > 0.002 ? scale : current,
      );
      const isSong = state.text.kind === "canto";
      const isBible = state.text.kind === "biblia";
      // Equivalent to EasyWorship's "Resize text to fit element": calculate
      // the largest safe size in the usable rectangle. Stable songs evaluate
      // all their sections together, so their visual scale never jumps.
      const configuredHorizontal = isSong
        ? state.songStyle.horizontalMargin ?? 8
        : isBible
          ? state.bibleStyle.horizontalMargin
          : 8;
      const configuredVertical = isSong
        ? state.songStyle.verticalMargin ?? 10
        : isBible
          ? state.bibleStyle.verticalMargin
          : 8;
      const stableSongStanzas =
        isSong && state.songStyle.stableFontSize
          ? state.text.sourceSongStanzas?.filter(Boolean) ?? []
          : [];
      // Do not use the current stanza alone as cache identity: the point of a
      // stable song size is that it fits every stanza in the same song.
      const songFitCacheKey =
        isSong && stableSongStanzas.length
          ? [
              outputViewport.width,
              outputViewport.height,
              configuredHorizontal,
              configuredVertical,
              state.text.fontFamily,
              state.text.fontSize,
              state.songStyle.growPercent,
              state.songStyle.shrinkPercent,
              state.songStyle.uppercase,
              stableSongStanzas.join("\u001f"),
            ].join("|")
          : null;
      const evaluate = (horizontalMargin: number, verticalMargin: number) => {
        if (isProjectableText) {
          element.style.left = `${horizontalMargin}%`;
          element.style.right = `${horizontalMargin}%`;
          element.style.top = `${verticalMargin}%`;
          element.style.bottom = `${verticalMargin}%`;
        }
        // Rango de tamaño compartido por Biblia y canciones: el tamaño normal
        // puede agrandarse un poco para textos cortos y achicarse un poco para
        // los largos, pero nunca tanto como para que un texto se vea gigante
        // y el siguiente diminuto. Por debajo del piso solo se baja como
        // último recurso, para no cortar nunca el texto.
        const sizeStyle = isSong ? state.songStyle : state.bibleStyle;
        const growPercent = Math.max(0, Math.min(60, sizeStyle.growPercent ?? 15));
        const shrinkPercent = Math.max(0, Math.min(60, sizeStyle.shrinkPercent ?? 20));
        // Las partes A y B de un versículo traen un tope común calculado al
        // dividir, así las dos se ven del mismo tamaño.
        const partCap = isBible ? Number(/data-fit-cap="(\d+(?:\.\d+)?)"/.exec(state.text.html)?.[1]) : NaN;
        const ceiling = Math.min(
          requestedSize * (1 + growPercent / 100),
          Number.isFinite(partCap) && partCap > 0 ? Math.max(partCap * scale, 4 * scale) : Number.POSITIVE_INFINITY,
        );
        const floor = Math.min(ceiling, Math.max(4 * scale, requestedSize * (1 - shrinkPercent / 100)));
        const applyCandidate = (fontSize: number) => {
          element.style.fontSize = `${fontSize}px`;
          element.style.setProperty("--fit-text-size", `${fontSize}px`);
          if (isBible) {
            element.style.setProperty(
              "--bible-reference-size",
              `${Math.max(8 * scale, state.bibleStyle.referenceFontSize * scale)}px`,
            );
            element.style.setProperty(
              "--bible-reference-height",
              `${Math.max(16 * scale, state.bibleStyle.referenceFontSize * BIBLE_REFERENCE_HEIGHT_SCALE * scale)}px`,
            );
            element.style.setProperty(
              "--bible-reference-gap",
              `${Math.max(5 * scale, state.bibleStyle.referenceFontSize * BIBLE_REFERENCE_GAP_SCALE * scale)}px`,
            );
          }
        };
        const contentFits = (fontSize: number, html = state.text.html) => {
          // A centered flex item can be clipped on both sides while its live
          // scrollHeight still reports the constrained box. Measure an
          // invisible, unconstrained copy instead so preview and real output
          // use the complete natural height of every song or Bible passage.
          const verticalGuard = Math.max(2 * scale, fontSize * 0.075);
          const horizontalGuard = Math.max(1 * scale, fontSize * 0.025);
          const availableWidth = Math.max(
            1,
            element.clientWidth - horizontalGuard * 2,
          );
          const availableHeight = Math.max(
            1,
            element.clientHeight - verticalGuard * 2,
          );
          const measurement = element.cloneNode(true) as HTMLElement;
          measurement.removeAttribute("id");
          Object.assign(measurement.style, {
            position: "fixed",
            visibility: "hidden",
            pointerEvents: "none",
            left: "-100000px",
            right: "auto",
            top: "0",
            bottom: "auto",
            width: `${availableWidth}px`,
            minWidth: "0",
            maxWidth: "none",
            height: "auto",
            minHeight: "0",
            maxHeight: "none",
            overflow: "visible",
            display: "block",
            transform: "none",
            transition: "none",
            animation: "none",
            fontSize: `${fontSize}px`,
          });
          measurement.innerHTML = html;
          const bibleSlide =
            measurement.querySelector<HTMLElement>(".bible-slide");
          const bibleVerseSlot =
            measurement.querySelector<HTMLElement>(".bible-verse-slot");
          if (bibleSlide) {
            Object.assign(bibleSlide.style, {
              height: "auto",
              minHeight: "0",
              overflow: "visible",
            });
          }
          if (bibleVerseSlot) {
            Object.assign(bibleVerseSlot.style, {
              display: "block",
              height: "auto",
              minHeight: "0",
              overflow: "visible",
              flex: "none",
            });
          }
          document.body.appendChild(measurement);
          const fits =
            measurement.scrollHeight <= availableHeight + 1 &&
            measurement.scrollWidth <= availableWidth + 1;
          measurement.remove();
          return fits;
        };
        const search = (test: (fontSize: number) => boolean, low: number, high: number) => {
          let bottom = low;
          let top = high;
          for (let step = 0; step < 11; step++) {
            const middle = (bottom + top) / 2;
            applyCandidate(middle);
            if (test(middle)) bottom = middle;
            else top = middle;
          }
          return bottom;
        };
        /** Mayor tamaño dentro del rango, o null si ni el piso alcanza. */
        const searchBand = (test: (fontSize: number) => boolean) => {
          applyCandidate(floor);
          if (!test(floor)) return null;
          applyCandidate(ceiling);
          if (test(ceiling)) return ceiling;
          return search(test, floor, ceiling);
        };
        const currentFits = (fontSize: number) => contentFits(fontSize);
        let best: number;
        if (stableSongStanzas.length) {
          // Canción estable: un mismo tamaño para todas las estrofas. Si una
          // estrofa es mucho más larga, no arrastra a toda la canción por
          // debajo del piso: solo esa estrofa se achica lo necesario.
          const cachedSongFit = songFitCacheKey ? songFitCache.get(songFitCacheKey) : undefined;
          let songSize: number;
          if (cachedSongFit !== undefined) songSize = cachedSongFit * scale;
          else {
            songSize =
              searchBand((fontSize) => stableSongStanzas.every((stanza) => contentFits(fontSize, stanza))) ?? floor;
            if (songFitCacheKey) rememberSongFit(songFitCacheKey, songSize / scale);
          }
          applyCandidate(songSize);
          best = currentFits(songSize) ? songSize : search(currentFits, 4 * scale, songSize);
        } else {
          best = searchBand(currentFits) ?? search(currentFits, 4 * scale, floor);
        }
        // Dejar el DOM con el valor aceptado aunque React reutilice el estado.
        applyCandidate(best);
        return {
          fontSize: best,
          // The reference is an independent lower-third. Keeping it at its
          // configured size reserves a stable row and prevents a long verse
          // from pushing into or clipping its label.
          referenceScale: 1,
          horizontalMargin,
          verticalMargin,
        };
      };

      let result = evaluate(configuredHorizontal, configuredVertical);
      // Keep the selected safe area stable. Changing its edges for a short
      // verse also moved the reference banner, which is visually distracting.
      setFitTextSize(result.fontSize);
      if (isBible)
        setBibleFit((current) =>
          Math.abs(current.referenceScale - result.referenceScale) > 0.002 ||
          current.horizontalMargin !== result.horizontalMargin ||
          current.verticalMargin !== result.verticalMargin
            ? {
                referenceScale: result.referenceScale,
                horizontalMargin: result.horizontalMargin,
                verticalMargin: result.verticalMargin,
              }
            : current,
        );
    };
    const frame = requestAnimationFrame(measure);
    const observer = new ResizeObserver(measure);
    if (element.parentElement) observer.observe(element.parentElement);
    document.fonts?.ready.then(measure).catch(() => undefined);
    window.addEventListener("resize", measure);
    return () => {
      cancelAnimationFrame(frame);
      observer.disconnect();
      window.removeEventListener("resize", measure);
    };
  }, [
    state.text.html,
    state.text.kind,
    state.text.visible,
    state.text.fontSize,
    state.text.fontFamily,
    state.text.position,
    state.text.title,
    state.text.titlePosition,
    state.bibleStyle.longVerseMode,
    state.bibleStyle.uppercase,
    state.bibleStyle.horizontalMargin,
    state.bibleStyle.verticalMargin,
    state.bibleStyle.fillScreen,
    state.bibleStyle.autoFit,
    state.bibleStyle.minimumFontSize,
    state.bibleStyle.referenceFontSize,
    state.bibleStyle.referencePosition,
    state.bibleStyle.referenceStyle,
    state.songStyle.uppercase,
    state.songStyle.autoFit,
    state.songStyle.minimumFontSize,
    state.songStyle.stableFontSize,
    state.songStyle.growPercent,
    state.songStyle.shrinkPercent,
    state.bibleStyle.growPercent,
    state.bibleStyle.shrinkPercent,
    state.songStyle.horizontalMargin,
    state.songStyle.verticalMargin,
    state.text.sourceSongStanzas,
    outputViewport.width,
    outputViewport.height,
    preview,
  ]);

  const bibleSafeArea = state.text.kind === "biblia";
  const songSafeArea = state.text.kind === "canto";
  const liveAudienceQr = state.text.html.includes("data-live-audience-qr");
  // Announcements have their own position and panel geometry (including the
  // lower-third designs).  Treating them as a full safe-area layer stretches
  // a top or bottom panel from edge to edge, which is especially visible as a
  // tall vertical accent line in the designer preview.
  const projectionSafeArea = bibleSafeArea || songSafeArea;
  const bibleFill = bibleSafeArea && state.bibleStyle.fillScreen;
  // Safety fitting is never optional for projected lyrics: clipping text is
  // worse than a measured reduction, especially in live meetings. Settings
  // preview runs on the same virtual output canvas, so it must use this exact
  // calculation too; otherwise it can falsely show clipped type.
  const fitText = projectionSafeArea;
  const uppercase =
    (state.text.kind === "biblia" && state.bibleStyle.uppercase) ||
    (state.text.kind === "canto" && state.songStyle.uppercase);
  const projectedHtml = uppercase
    ? forceUppercaseHtml(state.text.html)
    : state.text.html;
  const textStyle = {
    fontSize: (fitText ? fitTextSize : state.text.fontSize) + "px",
    fontFamily,
    textAlign: state.text.align,
    color: state.text.color,
    "--projection-text-color": state.text.color,
    backgroundColor: state.text.backgroundColor,
    "--projection-panel-color": state.text.backgroundColor,
    borderRadius: `${state.text.borderRadius}px`,
    textShadow: state.text.shadowEnabled
      ? `0 3px ${state.text.shadowBlur}px ${state.text.shadowColor}`
      : "none",
    textTransform: uppercase ? "uppercase" : "none",
    ...(projectionSafeArea
      ? {
          left: bibleSafeArea
            ? `${bibleFit.horizontalMargin}%`
            : songSafeArea
              ? `${state.songStyle.horizontalMargin ?? 8}%`
              : "8%",
          right: bibleSafeArea
            ? `${bibleFit.horizontalMargin}%`
            : songSafeArea
              ? `${state.songStyle.horizontalMargin ?? 8}%`
              : "8%",
          top: bibleSafeArea
            ? `${bibleFit.verticalMargin}%`
            : songSafeArea
              ? `${Math.max(
                  state.songStyle.verticalMargin ?? 10,
                  state.text.title && state.text.titlePosition === "top" ? 17 : 0,
                )}%`
              : "8%",
          bottom: bibleSafeArea
            ? `${bibleFit.verticalMargin}%`
            : songSafeArea
              ? `${Math.max(
                  state.songStyle.verticalMargin ?? 10,
                  state.text.title && state.text.titlePosition === "bottom" ? 17 : 0,
                )}%`
              : "8%",
          height: "auto",
          maxWidth: "none",
          transform: "none",
        }
      : {}),
    ...(fitText
      ? {
          // A fixed box lets us calculate the largest readable type size
          // instead of allowing the element to grow with its contents.
          height: "auto",
          overflow: "hidden",
          "--fit-text-size": fitTextSize + "px",
        }
      : {}),
    ...(bibleSafeArea
      ? {
          "--bible-reference-size": `${Math.max(8 * contentScale, state.bibleStyle.referenceFontSize * contentScale * bibleFit.referenceScale)}px`,
          "--bible-reference-height": `${Math.max(16 * contentScale, state.bibleStyle.referenceFontSize * BIBLE_REFERENCE_HEIGHT_SCALE * contentScale * bibleFit.referenceScale)}px`,
          "--bible-reference-gap": `${Math.max(5 * contentScale, state.bibleStyle.referenceFontSize * BIBLE_REFERENCE_GAP_SCALE * contentScale * bibleFit.referenceScale)}px`,
        }
      : {}),
  } as CSSProperties;

  return (
    <div
      className={`projection-stage ${preview ? "preview-stage" : ""} ${faithfulPreview ? "faithful-preview-stage" : ""}`}
      style={
        preview
          ? ({
              "--preview-text-size": `${Math.max(
                8,
                state.text.fontSize * (faithfulPreview ? 1 : 0.28),
              )}px`,
            } as CSSProperties)
          : undefined
      }
    >
      <div className="projection-background" style={imageZoomStyle(state.background)}>
        {previousUrl && (
          <MediaLayer
            key={`old-${previousUrl}`}
            url={previousUrl}
            speed={state.background.speed}
            className="fade-out"
            playback={state.video}
            preview={preview}
            fit={previousMediaFit}
          />
        )}
        {currentUrl && (
          <MediaLayer
            key={`new-${currentUrl}`}
            url={currentUrl}
            speed={state.background.speed}
            className="fade-in"
            playback={state.video}
            preview={preview}
            fit={requestedMediaFit}
            onMetadata={onVideoMetadata}
            onTime={onVideoTime}
            onEnded={onVideoEnded}
          />
        )}
        <div
          className="background-filters"
          style={{
            backgroundColor: `rgba(0,0,0,${state.background.dim / 100})`,
            backdropFilter: `blur(${state.background.blur}px)`,
          }}
        />
      </div>

      {state.capture?.visible && state.capture.sourceId && (
        <CaptureLayer capture={state.capture} preview={preview} />
      )}

      <div
        // Keep this layer mounted while its visibility changes so the exit
        // transition can finish when the operator clears projected text.
        ref={textRef}
        className={`projection-text position-${state.text.position} template-${state.text.template} projection-animation-${state.text.kind === "anuncio" ? state.text.animation : "none"} ${projectionSafeArea ? "projection-safe-area" : ""} ${bibleSafeArea ? "bible-safe-area" : ""} ${bibleFill ? "bible-fill" : ""} ${fitText ? "auto-fit-text" : ""} ${state.text.visible ? "layer-visible" : "layer-hidden"}`}
        style={textStyle}
        dangerouslySetInnerHTML={{ __html: projectedHtml }}
      />
      {state.text.kind === "canto" && state.text.title && (
        <div
          className={`song-title-banner title-position-${state.text.titlePosition} title-style-${state.text.titleStyle} ${state.text.visible ? "layer-visible" : "layer-hidden"}`}
          style={{
            color: state.text.titleColor,
            fontFamily: state.songStyle.titleFontFamily || state.text.fontFamily,
            backgroundColor:
              state.text.titleStyle === "none"
                ? "transparent"
                : state.text.titleBackground,
            fontSize: `${state.text.titleFontSize * (preview && !faithfulPreview ? 0.28 : 1)}px`,
            textTransform: state.songStyle.uppercase ? "uppercase" : "none",
            textShadow: state.text.shadowEnabled
              ? `0 3px ${state.text.shadowBlur}px ${state.text.shadowColor}`
              : "none",
          }}
        >
          {state.text.title}
        </div>
      )}
      {state.timer.visible && <div className={`projection-overlay overlay-${state.timer.position}`} style={{ fontSize: state.timer.fontSize, color: state.timer.color }}>{String(Math.floor(remaining / 60)).padStart(2, "0")}:{String(remaining % 60).padStart(2, "0")}</div>}
      {state.clock.visible && <div className={`projection-overlay clock-overlay overlay-${state.clock.position}`} style={{ fontSize: state.clock.fontSize, color: state.clock.color }}>{clock}</div>}
      {state.alert.visible && (
        <div
          className={`projection-alert overlay-${state.alert.position} alert-animation-${state.alert.animation}`}
          style={{
            color: state.alert.color,
            fontSize: `${state.alert.fontSize * (preview && !faithfulPreview ? 0.28 : 1)}px`,
          }}
        >
          <span>{state.alert.message}</span>
        </div>
      )}

      <div
        className={`lower-third ${state.lowerThird.visible ? "layer-visible" : "layer-hidden"}`}
      >
        <div className="lower-accent" />
        <div>
          <strong>{state.lowerThird.title}</strong>
          <span>{state.lowerThird.subtitle}</span>
        </div>
      </div>

      <PresentationLayer
        presentation={state.presentation}
        preview={preview}
        onSlideCount={onPresentationSlideCount}
        onSlideChange={onPresentationSlideChange}
      />

      <div
        className={`logo-layer logo-${state.church.logoMode} ${state.logo ? "layer-visible" : "layer-hidden"}`}
        style={{ backgroundColor: state.church.logoBackgroundColor }}
      >
        {state.church.logoUrl ? (
          <img
            className="church-logo"
            src={state.church.logoUrl}
            alt={state.church.name.trim() || "Logo de la iglesia"}
          />
        ) : (
          <div className="logo-mark">FL</div>
        )}
        {state.church.logoMode === "centered" && state.church.name.trim() && (
          <div className="church-identity">
            <strong>{state.church.name}</strong>
            {(state.church.address || state.church.city) && (
              <span>
                {[state.church.address, state.church.city]
                  .filter(Boolean)
                  .join(" · ")}
              </span>
            )}
          </div>
        )}
      </div>
      <div
        className={`blackout-layer ${state.blackout ? "layer-visible" : "layer-hidden"}`}
      />
    </div>
  );
}

function PresentationLayer({
  presentation,
  preview,
  onSlideCount,
  onSlideChange,
}: {
  presentation: ProjectionState["presentation"];
  preview: boolean;
  onSlideCount?: (count: number) => void;
  onSlideChange?: (index: number) => void;
}) {
  const viewer = useRef<PowerPointViewerHandle>(null);
  const [content, setContent] = useState<Uint8Array | null>(null);
  const [error, setError] = useState("");
  const [viewerMode, setViewerMode] = useState("edit");
  const navigationTimer = useRef<number | null>(null);
  const seenNavigationId = useRef(0);
  const mockSlide = presentation.previewSlides?.[presentation.slideIndex];

  useEffect(() => {
    setContent(null);
    setError("");
    setViewerMode("edit");
    if (
      (!presentation.path && !presentation.url) ||
      presentation.previewSlides?.length ||
      presentation.native
    )
      return;
    let cancelled = false;
    const read = presentation.path
      ? window.flProyector.readPresentation(presentation.path)
      : fetch(presentation.url!).then((response) => {
          if (!response.ok)
            throw new Error(
              `No se pudo leer la presentación (${response.status})`,
            );
          return response.arrayBuffer();
        });
    read
      .then((buffer) => {
        if (!cancelled) setContent(new Uint8Array(buffer));
      })
      .catch((reason) => {
        console.error("No se pudo cargar la presentación", reason);
        if (!cancelled)
          setError(
            reason instanceof Error && reason.message
              ? reason.message
              : "No se pudo abrir este archivo de PowerPoint.",
          );
      });
    return () => {
      cancelled = true;
    };
  }, [presentation.path, presentation.url, presentation.previewSlides, presentation.native]);

  useEffect(() => {
    if (!content || !presentation.visible) return;
    if (navigationTimer.current !== null)
      window.clearTimeout(navigationTimer.current);
    const enterPresentation = () => {
      try {
        const handle = viewer.current;
        if (!handle) {
          navigationTimer.current = window.setTimeout(enterPresentation, 100);
          return;
        }
        // Al entrar a presentación se descartan avances pedidos antes de
        // que el visor estuviera listo (si no, saltaba la primera animación).
        seenNavigationId.current = Number(presentation.navigationId || 0);
        if (typeof (handle as { setMode?: unknown }).setMode === "function") handle.setMode("present");
        else console.warn("El visor de PowerPoint no permite el modo presentación; se navega igual con las flechas.");
        // Do not call goTo here: it jumps straight to the final canvas of a
        // slide and bypasses its opening animation groups. Entering present
        // mode starts at the first slide and lets its own timeline seed it.
        navigationTimer.current = null;
      } catch (reason) {
        console.error("No se pudo iniciar la presentación", reason);
      }
    };
    navigationTimer.current = window.setTimeout(enterPresentation, 90);
    return () => {
      if (navigationTimer.current !== null)
        window.clearTimeout(navigationTimer.current);
      navigationTimer.current = null;
    };
  }, [content, presentation.path, presentation.url, presentation.visible]);

  useEffect(() => {
    const navigationId = Number(presentation.navigationId || 0);
    if (!content || !presentation.visible || navigationId <= seenNavigationId.current)
      return;
    // Aunque el visor no haya entrado al modo presentación (por ejemplo en
    // Mac sin pantalla completa), Siguiente/Anterior siguen cambiando de
    // diapositiva: antes el pedido se ignoraba y la presentación no avanzaba.
    seenNavigationId.current = navigationId;
    // The viewer's own presentation handler advances pending animation builds
    // first. It moves to the next slide only after the last build, matching
    // PowerPoint's normal “Siguiente” behavior.
    window.dispatchEvent(
      new KeyboardEvent("keydown", {
        key: presentation.navigationDirection === -1 ? "ArrowLeft" : "ArrowRight",
        bubbles: true,
        cancelable: true,
      }),
    );
  }, [content, presentation.navigationDirection, presentation.navigationId, presentation.visible]);

  if (!presentation.visible)
    return <div className="presentation-layer layer-hidden" />;

  // La muestra el PowerPoint instalado sobre el monitor del proyector, con
  // sus animaciones y transiciones originales.
  if (presentation.native)
    return (
      <div className={`presentation-layer layer-visible presentation-native ${preview ? "presentation-preview" : ""}`}>
        {preview && (
          <div className="presentation-native-card">
            <PresentationIcon />
            <strong>En PowerPoint</strong>
            <span>
              Diapositiva {presentation.slideIndex + 1}
              {presentation.slideCount > 0 ? ` de ${presentation.slideCount}` : ""}
            </span>
          </div>
        )}
      </div>
    );

  return (
    <div
      className={`presentation-layer layer-visible ${preview ? "presentation-preview" : ""}`}
    >
      {mockSlide ? (
        <img
          src={mockSlide}
          alt={`Diapositiva ${presentation.slideIndex + 1}`}
          style={presentation.zoom ? zoomTransform(presentation.zoom) : undefined}
        />
      ) : content ? (
        <PresentationErrorBoundary
          key={`${presentation.path || presentation.url}-${content.byteLength}`}
          fallback={
            <div className="presentation-loading">
              <PresentationIcon />
              No se pudo interpretar este archivo de PowerPoint.
            </div>
          }
        >
          <PowerPointViewer
            ref={viewer}
            className="fl-presentation-viewer"
            content={content}
            filePath={presentation.path || undefined}
            fileName={presentation.name}
            canEdit={false}
            defaultLocale="en"
            onSlideCountChange={onSlideCount}
            onActiveSlideChange={onSlideChange}
            onModeChange={setViewerMode}
          />
        </PresentationErrorBoundary>
      ) : (
        <div className="presentation-loading">
          <PresentationIcon />
          {error || "Cargando presentación…"}
        </div>
      )}
    </div>
  );
}

function PresentationIcon() {
  return (
    <svg viewBox="0 0 24 24" aria-hidden="true">
      <rect x="3" y="3" width="18" height="18" rx="3" />
      <path d="M9 17V7h4.2a3.2 3.2 0 0 1 0 6.4H9m0-3.2h4" />
    </svg>
  );
}

function MediaLayer({
  url,
  speed,
  className,
  playback,
  preview,
  fit,
  onMetadata,
  onTime,
  onEnded,
}: {
  url: string;
  speed: number;
  className: string;
  playback: ProjectionState["video"];
  preview: boolean;
  fit: "cover" | "contain" | "fill";
  onMetadata?: (duration: number) => void;
  onTime?: (time: number) => void;
  onEnded?: () => void;
}) {
  const fittedClassName = `${className} projection-media-fit-${fit}`;
  if (
    url.startsWith("data:image/") ||
    /\.(png|jpe?g|webp|gif|avif|bmp)(?:$|%)/i.test(decodeURIComponent(url))
  )
    return <img className={fittedClassName} src={url} />;
  return (
    <VideoLayer
      url={url}
      speed={speed}
      className={fittedClassName}
      playback={playback}
      preview={preview}
      fit={fit}
      onMetadata={onMetadata}
      onTime={onTime}
      onEnded={onEnded}
    />
  );
}

function VideoLayer({
  url,
  speed,
  className,
  playback,
  preview,
  fit,
  onMetadata,
  onTime,
  onEnded,
}: {
  url: string;
  speed: number;
  className: string;
  playback: ProjectionState["video"];
  preview: boolean;
  fit: "cover" | "contain" | "fill";
  onMetadata?: (duration: number) => void;
  onTime?: (time: number) => void;
  onEnded?: () => void;
}) {
  const ref = useRef<HTMLVideoElement>(null);
  const finishNotified = useRef(false);
  const resumeAfterSeek = useRef(false);
  const loopRestartPending = useRef(false);
  const lastPlaybackProgress = useRef({ time: -1, observedAt: Date.now(), recoveries: 0 });
  const restartBackgroundLoop = (video: HTMLVideoElement) => {
    if (!playback.loop || !playback.playing) return false;
    if (loopRestartPending.current) return true;
    loopRestartPending.current = true;
    // Do not combine the browser's native `loop` implementation with an
    // explicit seek. Chromium can otherwise retain the `ended` state at the
    // boundary (most noticeably in a Windows projection window), leaving a
    // background frozen on its last frame. Waiting for the seek to finish
    // gives every loop the same deterministic restart path.
    const resume = () => {
      video.removeEventListener("seeked", resume);
      loopRestartPending.current = false;
      if (!playback.playing || !playback.loop) return;
      video.play().catch(() => undefined);
    };
    try {
      video.pause();
      video.removeEventListener("seeked", resume);
      video.addEventListener("seeked", resume, { once: true });
      video.currentTime = 0;
      // A seek to zero from an already-zero element may not dispatch seeked.
      // In that case the media is not ended and can be resumed immediately.
      if (!video.seeking && !video.ended) resume();
    } catch {
      video.play().catch(() => undefined);
    }
    return true;
  };
  const notifyPlaybackEnded = (video: HTMLVideoElement) => {
    // Chromium occasionally leaves a looping video paused at its final frame
    // in a secondary Windows projection window. Restart it explicitly instead
    // of relying only on the native `loop` attribute.
    if (playback.loop) {
      restartBackgroundLoop(video);
      return;
    }
    if (preview || finishNotified.current) return;
    finishNotified.current = true;
    onEnded?.();
  };
  useEffect(() => {
    if (playback.playing && !playback.loop) finishNotified.current = false;
  }, [url, playback.commandId, playback.playing, playback.loop]);
  useEffect(() => {
    if (ref.current) ref.current.playbackRate = speed;
  }, [speed]);
  useEffect(() => {
    const video = ref.current;
    if (!video) return;
    video.volume = Math.max(0, Math.min(1, playback.volume));
    video.muted = preview || playback.muted;
    if (!playback.playing) {
      video.pause();
      return;
    }
    // A stopped video can retain its `ended` flag in Chromium even after its
    // currentTime was reset. Seeking it to the beginning before Play makes
    // the next remote "Reproducir" deterministic.
    if (
      video.ended ||
      (video.duration > 0 && video.duration - video.currentTime <= 0.05)
    ) {
      try {
        video.currentTime = 0;
      } catch {}
      // Do not wait only for `seeked`: certain MP4s do not emit it when the
      // element was stopped at zero, leaving the remote Play command inert.
      video.play().catch(() => {});
      return;
    }
    video.play().catch(() => {});
  }, [playback.playing, playback.volume, playback.muted, preview]);
  useEffect(() => {
    const video = ref.current;
    try {
      if (video && video.readyState >= 1) {
        resumeAfterSeek.current = playback.playing;
        const upperBound = Number.isFinite(video.duration)
          ? Math.max(0, video.duration - (playback.playing ? 0.05 : 0))
          : playback.seekTime;
        const target = Math.max(0, Math.min(playback.seekTime, upperBound));
        // `fastSeek` can leave some high-bitrate MP4 files stuck in Chromium
        // on Windows. The regular media seek is slower by a few milliseconds
        // but is dependable and lets Play/Stop remain responsive afterwards.
        if (Math.abs(video.currentTime - target) > 0.03)
          video.currentTime = target;
      }
    } catch {}
  }, [playback.commandId, playback.seekTime]);
  useEffect(() => {
    const video = ref.current;
    if (!video) return;
    const keepPlaying = () => {
      if (!playback.playing) return;
      if (loopRestartPending.current) return;
      if (
        playback.loop &&
        (video.ended ||
          (video.duration > 0 && video.duration - video.currentTime <= 0.25))
      ) {
        restartBackgroundLoop(video);
        return;
      }
      const now = Date.now();
      const moved =
        lastPlaybackProgress.current.time < 0 ||
        Math.abs(video.currentTime - lastPlaybackProgress.current.time) > 0.04 ||
        // A loop boundary moves the clock back to zero but is healthy motion.
        video.currentTime + 0.25 < lastPlaybackProgress.current.time;
      if (moved) {
        lastPlaybackProgress.current = {
          time: video.currentTime,
          observedAt: now,
          recoveries: 0,
        };
        if (video.paused) video.play().catch(() => {});
        return;
      }
      if (video.paused) {
        video.play().catch(() => {});
        return;
      }
      // Chromium can report a video as playing while its decoder is frozen,
      // especially with high-frame-rate MP4 backgrounds on Windows. Nudge the
      // media clock only after several seconds without progress; this avoids
      // touching normal playback while recovering a stuck frame.
      if (now - lastPlaybackProgress.current.observedAt < 3200) return;
      const recoveries = lastPlaybackProgress.current.recoveries + 1;
      if (playback.loop) {
        // A looped background must never sit on a reload/decoder recovery
        // screen.  Returning it to frame zero is both faster and more
        // reliable than `load()` for the high-frame-rate MP4s used as
        // backgrounds, and preserves the operator's loop intent.
        lastPlaybackProgress.current = {
          time: -1,
          observedAt: now,
          recoveries,
        };
        restartBackgroundLoop(video);
        return;
      }
      try {
        if (recoveries >= 2) {
          // A frozen hardware decoder sometimes ignores a small seek. Reload
          // the same source as a last resort; `canplay` below starts it again.
          video.load();
        } else {
          const duration = video.duration;
          video.currentTime =
            Number.isFinite(duration) && duration > 0
              ? Math.min(Math.max(0, duration - 0.08), video.currentTime + 0.08)
              : video.currentTime + 0.08;
        }
      } catch {}
      lastPlaybackProgress.current = {
        time: recoveries >= 2 ? -1 : video.currentTime,
        observedAt: now,
        recoveries,
      };
      video.play().catch(() => {});
    };
    const restart = () => {
      if (!playback.playing) return;
      if (video.ended && playback.loop) restartBackgroundLoop(video);
      else if (!video.ended) video.play().catch(() => {});
    };
    // Some codecs can pause after a stall or at a loop boundary in a
    // background/projection window. Keep the motion layer alive without
    // overriding the operator's explicit Pause command.
    const watchdog = window.setInterval(keepPlaying, 1500);
    video.addEventListener("stalled", restart);
    video.addEventListener("waiting", restart);
    video.addEventListener("canplay", restart);
    return () => {
      window.clearInterval(watchdog);
      video.removeEventListener("stalled", restart);
      video.removeEventListener("waiting", restart);
      video.removeEventListener("canplay", restart);
    };
  }, [playback.playing, playback.loop, url]);
  return (
    <video
      ref={ref}
      className={className}
      src={url}
      autoPlay
      // Looping is handled above through `onEnded`. Native media looping has
      // been unreliable with certain high-frame-rate MP4 files on Windows.
      loop={false}
      preload="auto"
      muted={preview || playback.muted}
      playsInline
      onLoadedMetadata={(event) => {
        const video = event.currentTarget;
        if (playback.seekTime > 0)
          video.currentTime = Math.min(
            playback.seekTime,
            video.duration || playback.seekTime,
          );
        onMetadata?.(video.duration);
      }}
      onDurationChange={(event) => onMetadata?.(event.currentTarget.duration)}
      onTimeUpdate={(event) => {
        const video = event.currentTarget;
        onTime?.(video.currentTime);
      }}
      onSeeked={(event) => {
        const video = event.currentTarget;
        onTime?.(video.currentTime);
        if (resumeAfterSeek.current && playback.playing && !video.ended)
          video.play().catch(() => {});
        resumeAfterSeek.current = false;
      }}
      onPause={(event) => {
        const video = event.currentTarget;
        if (
          playback.loop &&
          playback.playing &&
          (video.ended ||
            (video.duration > 0 && video.duration - video.currentTime <= 0.03))
        ) {
          restartBackgroundLoop(video);
          return;
        }
        if (playback.playing && video.ended)
          notifyPlaybackEnded(video);
      }}
      onEnded={(event) => notifyPlaybackEnded(event.currentTarget)}
    />
  );
}

/** Acerca una zona de la imagen proyectada con una transición suave. */
function imageZoomStyle(background: ProjectionState["background"]): CSSProperties | undefined {
  if (background.kind !== "image" || !background.zoom) return undefined;
  return zoomTransform(background.zoom);
}

function zoomTransform(zoom: Partial<import("../../shared/types").ImageZoom>): CSSProperties {
  const { scale, x, y } = clampImageZoom(zoom);
  return {
    transformOrigin: "0 0",
    transform: `translate(${(0.5 - scale * x) * 100}%, ${(0.5 - scale * y) * 100}%) scale(${scale})`,
    transition: "transform 450ms cubic-bezier(0.2, 0, 0, 1)",
    willChange: "transform",
  };
}

/**
 * Ventana o pantalla capturada en vivo. La pide con getDisplayMedia; el
 * proceso principal entrega la fuente elegida sin mostrar el selector.
 * El sonido sigue saliendo del programa original (capturarlo y volver a
 * reproducirlo generaría eco).
 */
function CaptureLayer({
  capture,
  preview,
}: {
  capture: ProjectionState["capture"];
  preview: boolean;
}) {
  const ref = useRef<HTMLVideoElement>(null);
  const [error, setError] = useState("");
  useEffect(() => {
    let stream: MediaStream | null = null;
    let cancelled = false;
    setError("");
    const video = {
      frameRate: { ideal: preview ? 12 : 30, max: 60 },
      cursor: capture.cursor ? "always" : "never",
    } as MediaTrackConstraints;
    navigator.mediaDevices
      .getDisplayMedia({ video, audio: false })
      .then((value) => {
        if (cancelled) {
          value.getTracks().forEach((track) => track.stop());
          return;
        }
        stream = value;
        const track = value.getVideoTracks()[0];
        track?.addEventListener("ended", () => setError("La ventana se cerró o ya no está disponible."));
        if (ref.current) {
          ref.current.srcObject = value;
          void ref.current.play().catch(() => {});
        }
      })
      .catch((reason) => {
        console.warn("No se pudo capturar la ventana", reason);
        if (!cancelled) setError("No se pudo capturar la ventana. Volvé a elegirla.");
      });
    return () => {
      cancelled = true;
      stream?.getTracks().forEach((track) => track.stop());
    };
  }, [capture.sourceId, capture.sessionId, capture.cursor, preview]);
  return (
    <div className="projection-capture">
      <video ref={ref} muted playsInline autoPlay style={{ objectFit: capture.fit }} />
      {error && <div className="projection-capture-error">{error}</div>}
    </div>
  );
}
