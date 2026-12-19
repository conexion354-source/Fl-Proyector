export type MediaItem = {
  id: number;
  name: string;
  path: string;
  url: string;
  tags: string[];
  favoriteSlot: number | null;
  kind: "image" | "video";
};

export type OpenverseMediaResult = {
  provider: "Openverse";
  externalId: string;
  kind: "image";
  title: string;
  query: string;
  previewUrl: string;
  downloadUrl: string;
  sourceUrl: string;
  creator: string;
  creatorUrl: string;
  width: number;
  height: number;
  license: string;
  licenseUrl: string;
  source: string;
};

export type OpenverseSearchResponse = {
  items: OpenverseMediaResult[];
  page: number;
  totalResults: number;
  hasMore: boolean;
};

export type SongCategory = { id: number; name: string; songCount: number };
export type LyricsSearchResult = {
  provider: "LRCLIB";
  externalId: number;
  title: string;
  artist: string;
  album: string;
  duration: number;
  lyrics: string;
};
export type SongSectionType =
  | "verse"
  | "chorus"
  | "prechorus"
  | "bridge"
  | "intro"
  | "interlude"
  | "ending"
  | "other";
export type Song = {
  id: number;
  title: string;
  color: string;
  categoryId: number | null;
  categoryName: string | null;
  content: string;
  sectionTypes: SongSectionType[];
  shadowEnabled: boolean;
  shadowColor: string;
  shadowBlur: number;
  /** Letra en texto con marcas [Estrofa 1]… (editor de texto). */
  lyrics?: string;
  /** Orden de presentación: nombres de sección, se pueden repetir. */
  arrangement?: string[];
  /** Máximo de renglones por diapositiva (0 = sin límite). */
  maxLines?: number;
  author?: string;
  songKey?: string;
  tags?: string;
  copyright?: string;
  createdAt: string;
  updatedAt: string;
};
export type BibleVersion = {
  id: number;
  code: string;
  name: string;
  language: string;
  enabled: boolean;
};
export type BibleBook = { book: string; chapters: number };
export type BibleVerse = {
  book: string;
  chapter: number;
  verse: number;
  text: string;
};
export type Meeting = {
  id: number;
  name: string;
  color: string;
  date: string | null;
  createdAt: string;
  itemCount: number;
};
export type MeetingItemType =
  | "announcement"
  | "song"
  | "bible"
  | "media"
  | "presentation"
  | "capture";
export type MeetingItem = {
  id: number;
  meetingId: number;
  position: number;
  type: MeetingItemType;
  title: string;
  color: string;
  payload: Record<string, unknown>;
  createdAt: string;
};
export type DisplayInfo = {
  id: number;
  label: string;
  width: number;
  height: number;
  scaleFactor: number;
  cssWidth: number;
  cssHeight: number;
  primary: boolean;
};
export type DisplaySettings = {
  aspectRatio: "auto" | "16:9" | "16:10" | "4:3" | "3:1" | "custom";
  backgroundColor: string;
  resolution: "display" | "1920x1080" | "1536x512" | "1280x720" | "1024x768";
  /**
   * Dónde se dibuja la salida dentro de la señal de video.
   * "fit": centrada y ajustada a la ventana (comportamiento original).
   * "top-left" / "offset": tamaño exacto en píxeles, para controladores LED
   * que muestran solo un recuadro de una señal más grande (p. ej. 1536×512
   * dentro de 1920×1080).
   */
  outputPlacement: "fit" | "top-left" | "offset";
  outputOffsetX: number;
  outputOffsetY: number;
  mainDisplayId: number | null;
  thirdDisplayEnabled: boolean;
  thirdDisplayId: number | null;
  previewEnabled: boolean;
  previewDisplayId: number | null;
  /** "powerpoint": usa el PowerPoint instalado (Windows) para ver los efectos tal cual. */
  presentationEngine: "powerpoint" | "builtin";
  /** Tamaño de la interfaz: 0 = automático según la pantalla; si no, porcentaje. */
  uiScale: number;
};

export type ChurchSettings = {
  name: string;
  address: string;
  city: string;
  phone: string;
  email: string;
  website: string;
  logoPath: string | null;
  logoUrl: string | null;
  logoMode: "centered" | "fullscreen";
  logoBackgroundColor: string;
};

export type BibleDisplaySettings = {
  uppercase: boolean;
  showReference: boolean;
  showVersion: boolean;
  textFontFamily: string;
  referenceFontFamily: string;
  textFontSize: number;
  minimumFontSize: number;
  autoFit: boolean;
  referenceFontSize: number;
  textColor: string;
  textShadowEnabled: boolean;
  textShadowColor: string;
  textShadowBlur: number;
  referenceColor: string;
  referenceBackground: string;
  referenceStyle:
    | "minimal"
    | "pill"
    | "bar"
    | "glass"
    | "underline"
    | "ribbon"
    | "lower-third"
    | "broadcast";
  referenceAnimation: "none" | "fade" | "slide-left" | "slide-up" | "zoom";
  referencePosition: "before" | "after";
  fillScreen: boolean;
  horizontalMargin: number;
  verticalMargin: number;
  longVerseMode: "auto-fit" | "split" | "split-halves";
  maxLinesPerSlide: number;
  /** Cuánto puede agrandarse un pasaje corto respecto del tamaño normal (%). */
  growPercent: number;
  /** Cuánto puede achicarse un pasaje largo antes de dividirlo en A y B (%). */
  shrinkPercent: number;
};

export type SongDisplaySettings = {
  uppercase: boolean;
  fontFamily: string;
  fontSize: number;
  minimumFontSize: number;
  autoFit: boolean;
  /** Keeps one visual scale for every section of the song currently on air. */
  stableFontSize: boolean;
  horizontalMargin: number;
  verticalMargin: number;
  textColor: string;
  backgroundColor: string;
  position: "top" | "center" | "bottom" | "lower";
  align: "left" | "center" | "right";
  borderRadius: number;
  template:
    | "plain"
    | "classic"
    | "accent"
    | "glass"
    | "solid"
    | "gradient"
    | "lower-third"
    | "broadcast"
    | "glass-accent";
  showTitle: boolean;
  titleColor: string;
  titleBackground: string;
  titleFontFamily: string;
  titleFontSize: number;
  titleStyle: "none" | "bar" | "pill" | "glass" | "ribbon" | "accent";
  titlePosition: "top" | "center" | "bottom";
  /** Cuánto puede agrandarse una estrofa corta respecto del tamaño normal (%). */
  growPercent: number;
  /** Cuánto puede achicarse una estrofa larga (%). */
  shrinkPercent: number;
};

export const initialDisplaySettings: DisplaySettings = {
  aspectRatio: "auto",
  backgroundColor: "#000000",
  resolution: "display",
  outputPlacement: "fit",
  outputOffsetX: 0,
  outputOffsetY: 0,
  mainDisplayId: null,
  thirdDisplayEnabled: false,
  thirdDisplayId: null,
  previewEnabled: false,
  previewDisplayId: null,
  presentationEngine: "powerpoint",
  uiScale: 0,
};
/** Proporción fija elegida en la configuración, o null en "auto". */
export function fixedAspectRatio(aspectRatio: DisplaySettings["aspectRatio"]) {
  switch (aspectRatio) {
    case "16:9":
    case "custom":
      return 16 / 9;
    case "16:10":
      return 16 / 10;
    case "4:3":
      return 4 / 3;
    case "3:1":
      return 3;
    default:
      return null;
  }
}

/**
 * Tamaño del lienzo de salida para un monitor de `hostWidth × hostHeight`,
 * con la misma regla que usa el proceso principal: la resolución pedida no
 * supera al monitor y luego se aplica la proporción fija, si la hay.
 */
export function fitOutputSize(settings: DisplaySettings, hostWidth: number, hostHeight: number) {
  const requested =
    settings.resolution === "display" ? null : settings.resolution.split("x").map(Number);
  let width = requested ? Math.min(requested[0], hostWidth) : hostWidth;
  let height = requested ? Math.min(requested[1], hostHeight) : hostHeight;
  const ratio = fixedAspectRatio(settings.aspectRatio);
  if (ratio) {
    if (width / height > ratio) width = height * ratio;
    else height = width / ratio;
  }
  return { width: Math.max(1, Math.round(width)), height: Math.max(1, Math.round(height)) };
}

/** Lienzos muy anchos y bajos (p. ej. pantallas LED 3:1). */
export function isUltraWideOutput(viewport: { width: number; height: number }) {
  return viewport.width / Math.max(1, viewport.height) >= 2;
}

export const initialChurchSettings: ChurchSettings = {
  name: "Mi Iglesia",
  address: "",
  city: "",
  phone: "",
  email: "",
  website: "",
  logoPath: null,
  logoUrl: null,
  logoMode: "centered",
  logoBackgroundColor: "#090b10",
};
export const initialBibleDisplaySettings: BibleDisplaySettings = {
  uppercase: false,
  showReference: true,
  showVersion: true,
  textFontFamily: "Inter",
  referenceFontFamily: "Inter",
  textFontSize: 60,
  minimumFontSize: 38,
  autoFit: true,
  referenceFontSize: 24,
  textColor: "#ffffff",
  textShadowEnabled: true,
  textShadowColor: "#000000",
  textShadowBlur: 14,
  referenceColor: "#ffffff",
  referenceBackground: "#4f46e5",
  referenceStyle: "pill",
  referenceAnimation: "fade",
  referencePosition: "after",
  fillScreen: false,
  horizontalMargin: 8,
  verticalMargin: 10,
  longVerseMode: "split-halves",
  maxLinesPerSlide: 3,
  growPercent: 15,
  shrinkPercent: 20,
};
export const initialSongDisplaySettings: SongDisplaySettings = {
  uppercase: false,
  fontFamily: "Inter",
  fontSize: 64,
  minimumFontSize: 32,
  autoFit: true,
  stableFontSize: true,
  horizontalMargin: 8,
  verticalMargin: 10,
  textColor: "#ffffff",
  backgroundColor: "rgba(0,0,0,0)",
  position: "center",
  align: "center",
  borderRadius: 12,
  template: "plain",
  showTitle: false,
  titleColor: "#ffffff",
  titleBackground: "#4f46e5",
  titleFontFamily: "Inter",
  titleFontSize: 30,
  titleStyle: "bar",
  titlePosition: "top",
  growPercent: 15,
  shrinkPercent: 20,
};

export type BackgroundState = {
  id: number | null;
  url: string | null;
  name: string;
  kind: "image" | "video" | null;
  dim: number;
  blur: number;
  speed: 0.5 | 1 | 1.5;
  /** Zoom de una imagen proyectada: escala y punto central (0–1). */
  zoom?: ImageZoom;
};

export type ImageZoom = { scale: number; x: number; y: number };

export const MAX_IMAGE_ZOOM = 6;

/** Limita el zoom para que nunca se vea el borde de la imagen. */
export function clampImageZoom(zoom: Partial<ImageZoom> | undefined): ImageZoom {
  const scale = Math.max(1, Math.min(MAX_IMAGE_ZOOM, Number(zoom?.scale) || 1));
  const half = 0.5 / scale;
  const clamp = (value: unknown) =>
    Math.max(half, Math.min(1 - half, Number.isFinite(Number(value)) ? Number(value) : 0.5));
  return { scale, x: clamp(zoom?.x), y: clamp(zoom?.y) };
}

export type VideoPlaybackState = {
  playing: boolean;
  /** Los fondos animados repiten; el contenido audiovisual se reproduce una sola vez. */
  loop: boolean;
  volume: number;
  muted: boolean;
  seekTime: number;
  commandId: number;
  /** Playback telemetry is shared with the remote controller. */
  duration: number;
  currentTime: number;
};

export type PresentationState = {
  path: string | null;
  url: string | null;
  name: string;
  slideIndex: number;
  slideCount: number;
  /** A command token advances PowerPoint builds before changing slide. */
  navigationId: number;
  navigationDirection: -1 | 1;
  visible: boolean;
  previewSlides?: string[];
  /** La presentación la está mostrando el PowerPoint instalado. */
  native?: boolean;
  /** Zoom de una imagen proyectada desde la reunión (una sola diapositiva). */
  zoom?: ImageZoom;
};
export type OverlayTimer = { visible: boolean; running: boolean; startedAt: number; duration: number; remaining: number; position: "top" | "center" | "bottom"; fontSize: number; color: string };
export type OverlayClock = { visible: boolean; position: "top" | "center" | "bottom"; fontSize: number; color: string };
export type OverlayAlert = {
  visible: boolean;
  message: string;
  position: "top" | "center" | "bottom";
  fontSize: number;
  color: string;
  animation: "none" | "pulse" | "scroll" | "bounce";
};

export type SavedAlert = Omit<OverlayAlert, "visible"> & {
  id: string;
  name: string;
};

export type ProjectionState = {
  outputViewport: {
    width: number;
    height: number;
    scaleFactor: number;
  };
  background: BackgroundState;
  text: {
    html: string;
    visible: boolean;
    kind: "biblia" | "canto" | "anuncio";
    /** Song and section currently feeding the projection, when applicable. */
    sourceSongId?: number | null;
    sourceSectionIndex?: number | null;
    /** Complete song sections used to establish a stable on-air type scale. */
    sourceSongStanzas?: string[] | null;
    /** Last Bible verse feeding the projection, retained for settings previews. */
    sourceBibleText?: string | null;
    sourceBibleReference?: string | null;
    sourceBibleVersion?: string | null;
    fontSize: number;
    fontFamily: string;
    align: "left" | "center" | "right";
    color: string;
    backgroundColor: string;
    position: "top" | "center" | "bottom" | "lower";
    borderRadius: number;
    template: SongDisplaySettings["template"];
    animation: "none" | "fade" | "slide-left" | "slide-up" | "zoom";
    shadowEnabled: boolean;
    shadowColor: string;
    shadowBlur: number;
    title: string;
    titlePosition: "top" | "center" | "bottom";
    titleColor: string;
    titleBackground: string;
    titleFontSize: number;
    titleStyle: "none" | "bar" | "pill" | "glass" | "ribbon" | "accent";
  };
  lowerThird: { title: string; subtitle: string; visible: boolean };
  presentation: PresentationState;
  video: VideoPlaybackState;
  bibleStyle: BibleDisplaySettings;
  songStyle: SongDisplaySettings;
  church: ChurchSettings;
  timer: OverlayTimer;
  clock: OverlayClock;
  alert: OverlayAlert;
  /** Ventana o pantalla capturada en vivo (Chrome, Zoom, otro programa). */
  capture: CaptureState;
  blackout: boolean;
  logo: boolean;
};

export type CaptureState = {
  visible: boolean;
  sourceId: string | null;
  name: string;
  kind: "window" | "screen";
  /** Mostrar el puntero del mouse en la captura. */
  cursor: boolean;
  fit: "contain" | "cover";
  /** Cambia en cada inicio para reabrir la captura. */
  sessionId: number;
};

export type CaptureSource = {
  id: string;
  name: string;
  kind: "window" | "screen";
  thumbnail: string;
  icon: string | null;
};

export const initialProjectionState: ProjectionState = {
  outputViewport: { width: 1920, height: 1080, scaleFactor: 1 },
  background: {
    id: null,
    url: null,
    name: "",
    kind: null,
    dim: 30,
    blur: 0,
    speed: 1,
  },
  text: {
    html: "<p>Bienvenidos</p>",
    visible: true,
    kind: "biblia",
    sourceSongId: null,
    sourceSectionIndex: null,
    sourceSongStanzas: null,
    sourceBibleText: null,
    sourceBibleReference: null,
    sourceBibleVersion: null,
    fontSize: 64,
    fontFamily: "Inter",
    align: "center",
    color: "#ffffff",
    backgroundColor: "rgba(0,0,0,0)",
    position: "center",
    borderRadius: 12,
    template: "plain",
    animation: "fade",
    shadowEnabled: true,
    shadowColor: "#000000",
    shadowBlur: 14,
    title: "",
    titlePosition: "bottom",
    titleColor: "#ffffff",
    titleBackground: "#4f46e5",
    titleFontSize: 30,
    titleStyle: "bar",
  },
  lowerThird: { title: "", subtitle: "", visible: false },
  presentation: {
    path: null,
    url: null,
    name: "",
    slideIndex: 0,
    slideCount: 0,
    navigationId: 0,
    navigationDirection: 1,
    visible: false,
  },
  video: { playing: false, loop: true, volume: 1, muted: false, seekTime: 0, commandId: 0, duration: 0, currentTime: 0 },
  bibleStyle: initialBibleDisplaySettings,
  songStyle: initialSongDisplaySettings,
  church: initialChurchSettings,
  timer: { visible: false, running: false, startedAt: 0, duration: 300, remaining: 300, position: "top", fontSize: 42, color: "#ffffff" },
  clock: { visible: false, position: "top", fontSize: 36, color: "#ffffff" },
  alert: { visible: false, message: "Bebé llorando", position: "bottom", fontSize: 42, color: "#ffffff", animation: "pulse" },
  capture: { visible: false, sourceId: null, name: "", kind: "window", cursor: true, fit: "contain", sessionId: 0 },
  blackout: false,
  logo: false,
};

export type ProjectionPatch = Partial<
  Omit<
    ProjectionState,
    | "background"
    | "text"
    | "lowerThird"
    | "presentation"
    | "video"
    | "bibleStyle"
    | "songStyle"
    | "church"
    | "timer"
    | "clock"
    | "alert"
    | "capture"
    | "outputViewport"
  >
> & {
  capture?: Partial<CaptureState>;
  background?: Partial<BackgroundState>;
  text?: Partial<ProjectionState["text"]>;
  lowerThird?: Partial<ProjectionState["lowerThird"]>;
  presentation?: Partial<PresentationState>;
  video?: Partial<VideoPlaybackState>;
  bibleStyle?: Partial<BibleDisplaySettings>;
  songStyle?: Partial<SongDisplaySettings>;
  church?: Partial<ChurchSettings>;
  timer?: Partial<OverlayTimer>;
  clock?: Partial<OverlayClock>;
  alert?: Partial<OverlayAlert>;
  outputViewport?: Partial<ProjectionState["outputViewport"]>;
};

export type LiveAudienceStatus = {
  active: boolean;
  code: string | null;
  viewers: number;
};

export type UpdateStatus = {
  state:
    | "idle"
    | "current"
    | "checking"
    | "available"
    | "downloading"
    | "downloaded"
    | "error"
    | "development";
  currentVersion: string;
  availableVersion: string | null;
  progress: number | null;
  message: string;
  packaged: boolean;
};

export type ReleaseHistoryEntry = {
  version: string;
  title: string;
  publishedAt: string | null;
  changes: string[];
};
