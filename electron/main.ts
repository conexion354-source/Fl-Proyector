import {
  app,
  BrowserWindow,
  ipcMain,
  Menu,
  screen,
  protocol,
  net,
  dialog,
  shell,
  desktopCapturer,
  session,
} from "electron";
import { join, basename, extname } from "node:path";
import { pathToFileURL } from "node:url";
import { mkdir, readdir, copyFile, readFile, rename, rm, writeFile } from "node:fs/promises";
import { createWriteStream, createReadStream } from "node:fs";
import { stat } from "node:fs/promises";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { networkInterfaces, tmpdir } from "node:os";
import { spawn } from "node:child_process";
import { createRequire } from "node:module";
import chokidar from "chokidar";
import { XMLParser } from "fast-xml-parser";
import { AppDatabase } from "./database.js";
import { startRemoteServer } from "./server.js";
import { NativePowerPoint } from "./powerpointNative.js";
import {
  fixedAspectRatio,
  initialProjectionState,
  type BibleDisplaySettings,
  type ChurchSettings,
  type DisplaySettings,
  type ProjectionPatch,
  type CaptureSource,
  type ProjectionState,
  type SongDisplaySettings,
  type MediaItem,
  type LyricsSearchResult,
  type OpenverseMediaResult,
  type OpenverseSearchResponse,
  type ReleaseHistoryEntry,
  type UpdateStatus,
} from "../shared/types.js";
import { splitSongStanzas } from "../shared/songSections.js";

// A projector window must keep decoding motion backgrounds even when Windows
// considers it occluded or unfocused behind the operator window.
if (process.platform === "win32") {
  app.commandLine.appendSwitch("disable-renderer-backgrounding");
  // Los videos de la reunión se reproducen con sonido en la ventana del
  // proyector sin que nadie haga clic en ella.
  app.commandLine.appendSwitch("autoplay-policy", "no-user-gesture-required");
  app.commandLine.appendSwitch("disable-backgrounding-occluded-windows");
  app.commandLine.appendSwitch("disable-background-timer-throttling");
}

protocol.registerSchemesAsPrivileged([
  {
    scheme: "fl-media",
    privileges: {
      standard: true,
      secure: true,
      supportFetchAPI: true,
      stream: true,
    },
  },
]);
const ffmpegPath = createRequire(import.meta.url)("ffmpeg-static") as
  | string
  | null;
const { autoUpdater } = createRequire(import.meta.url)(
  "electron-updater",
) as typeof import("electron-updater");

type BibleData = Record<string, Record<string, Record<string, string>>>;

const xmlList = <T>(value: T | T[] | undefined): T[] =>
  value === undefined ? [] : Array.isArray(value) ? value : [value];

function parseXmlBible(xml: string): BibleData {
  const document = new XMLParser({
    ignoreAttributes: false,
    attributeNamePrefix: "@_",
    textNodeName: "#text",
    trimValues: true,
  }).parse(xml) as { XMLBIBLE?: { BIBLEBOOK?: unknown } };
  const data: BibleData = {};

  for (const book of xmlList(document.XMLBIBLE?.BIBLEBOOK) as Record<
    string,
    unknown
  >[]) {
    const bookName = String(book["@_bname"] || "").trim();
    if (!bookName) continue;
    const chapters: Record<string, Record<string, string>> = {};
    for (const chapter of xmlList(book.CHAPTER) as Record<string, unknown>[]) {
      const chapterNumber = String(chapter["@_cnumber"] || "").trim();
      if (!chapterNumber) continue;
      const verses: Record<string, string> = {};
      for (const verse of xmlList(chapter.VERS) as Record<string, unknown>[]) {
        const verseNumber = String(verse["@_vnumber"] || "").trim();
        const text = String(verse["#text"] || "")
          .replace(/\s+/g, " ")
          .trim();
        if (verseNumber && text) verses[verseNumber] = text;
      }
      if (Object.keys(verses).length) chapters[chapterNumber] = verses;
    }
    if (Object.keys(chapters).length) data[bookName] = chapters;
  }
  if (!Object.keys(data).length)
    throw new Error("El archivo XML no contiene versículos bíblicos válidos.");
  return data;
}

let controlWindow: BrowserWindow | null = null;
let projectionWindow: BrowserWindow | null = null;
let thirdProjectionWindow: BrowserWindow | null = null;
let previewProjectionWindow: BrowserWindow | null = null;
let floatingPreviewWindow: BrowserWindow | null = null;
let previewState: ProjectionState | null = null;
let projectionFrozen = false;
let frozenProjectionState: ProjectionState | null = null;
let liveAudienceWindow: BrowserWindow | null = null;
let tagsDialogWindow: BrowserWindow | null = null;
let projectionDisplayId: number | null = null;
let state: ProjectionState = structuredClone(initialProjectionState);
let database: AppDatabase;
let bibleSplitOverrides: Record<string, number> = {};
let remoteServer: ReturnType<typeof startRemoteServer>;
let remoteActiveMediaItemId: number | null = null;
let remoteReturnState: Pick<ProjectionState, "background" | "video"> | null = null;
let videoReturnBackground: ProjectionState["background"] | null = null;
/** Presentación abierta en el PowerPoint instalado (Windows). */
let nativeShow: {
  controller: NativePowerPoint;
  path: string;
  slide: number;
  navigationId: number;
  hidProjector: boolean;
} | null = null;
/** Archivos que PowerPoint no pudo abrir: vuelven al visor incorporado. */
const nativeShowFailures = new Set<string>();
const POWERPOINT_EXTENSIONS = /\.(pptx|ppsx|pptm|ppsm|potx|potm|ppt|pps|pot)$/i;
let videoFinishScheduled = false;
let mediaDir = "";
let meetingMediaDir = "";
let churchAssetsDir = "";
let updaterConfigured = false;
let liveAudienceCaptureTimer: ReturnType<typeof setTimeout> | null = null;
let liveAudienceCaptureRetryTimer: ReturnType<typeof setTimeout> | null = null;
const remoteLanUrl = "http://fl-proyector.local:3001";
const openverseSearchCache = new Map<
  string,
  { expiresAt: number; value: OpenverseSearchResponse }
>();
const openverseResultCache = new Map<
  string,
  { expiresAt: number; value: OpenverseMediaResult }
>();
let updateStatus: UpdateStatus = {
  state: app.isPackaged ? "idle" : "development",
  currentVersion: app.getVersion(),
  availableVersion: null,
  progress: null,
  message: app.isPackaged
    ? "Todavía no se buscaron actualizaciones."
    : "La búsqueda está desactivada mientras se prueba el sistema.",
  packaged: app.isPackaged,
};

const bundledReleaseHistory: ReleaseHistoryEntry[] = [
  {
    version: "10.12.8",
    title: "Pantallas LED 3:1",
    publishedAt: "2026-12-20T00:00:00Z",
    changes: [
      "Nueva relación de aspecto 3:1 y resolución 1536 × 512 para pantallas LED anchas.",
      "Nueva opción Posición en la señal: tamaño exacto arriba a la izquierda o en una posición X/Y, para controladores LED que toman un recuadro de la señal.",
      "En pantallas muy anchas los fondos llenan la pantalla sin estirarse, y la vista en vivo y la transmisión muestran la forma real de la salida.",
    ],
  },
  {
    version: "10.11.52",
    title: "Instalador de macOS corregido",
    publishedAt: "2026-11-02T00:00:00Z",
    changes: [
      "El instalador para macOS Apple Silicon firma la aplicación antes de crear el DMG y el ZIP.",
      "Se corrige el rechazo de macOS que indicaba que la aplicación estaba dañada.",
      "Las versiones publicadas incluyen instaladores para Windows y macOS Apple Silicon.",
    ],
  },
  {
    version: "10.11.49",
    title: "Fondos en movimiento más estables",
    publishedAt: "2026-11-01T00:00:00Z",
    changes: [
      "Los fondos de video en bucle se reinician de forma controlada al terminar y ya no recargan el archivo durante la reproducción.",
      "Se suavizó la barra de avance de video y se corrigieron bordes duplicados en los buscadores.",
      "La lista bíblica aprovecha mejor el espacio, evita recortar versículos largos y elimina etiquetas innecesarias.",
    ],
  },
  {
    version: "10.11.48",
    title: "Lista bíblica estable en Windows",
    publishedAt: "2026-10-20T00:00:00Z",
    changes: [
      "Se corrigió la visualización de los versículos en Windows para que las tarjetas no queden como barras vacías.",
      "La lista bíblica conserva ahora medidas y colores seguros con los temas claro y oscuro.",
    ],
  },
  {
    version: "10.11.47",
    title: "Versículos completos y división cuidada",
    publishedAt: "2026-10-05T00:00:00Z",
    changes: [
      "Cada versículo vuelve a estar disponible completo; A/B aparece solamente como alternativa cuando el texto requiere una división.",
      "Las divisiones A/B se pueden ajustar palabra por palabra y quedan guardadas para cada versículo y versión bíblica.",
      "Se optimizó el cálculo de textos largos para una navegación más fluida, especialmente en equipos Windows.",
    ],
  },
  {
    version: "10.11.46",
    title: "Control remoto que acompaña cada red",
    publishedAt: "2026-10-04T00:00:00Z",
    changes: [
      "El QR y la web app usan ahora una dirección local estable: al cambiar de Wi-Fi, el teléfono busca el sistema de esa iglesia sin depender de Internet ni de una IP anterior.",
      "La detección automática conserva el QR y las direcciones directas como respaldo para redes que bloqueen el descubrimiento local.",
      "Se incorporan las mejoras recientes de estabilidad al proyectar canciones largas y el botón de limpiar más discreto en el control remoto.",
    ],
  },
  {
    version: "10.11.45",
    title: "Operador bíblico y vista previa mejorados",
    publishedAt: "2026-09-27T00:00:00Z",
    changes: [
      "La navegación bíblica vuelve a usar selectores simples y permite avanzar con Enter entre versión, libro, capítulo y versículo.",
      "La vista previa ahora usa el mismo marco de salida para representar con precisión los saltos de línea del proyector.",
      "Las reuniones se controlan con un clic sobre cada elemento y las alertas y el historial bíblico se integran al flujo de proyección.",
    ],
  },
  {
    version: "10.11.44",
    title: "Navegación de versículos sin filtros",
    publishedAt: "2026-09-26T00:00:00Z",
    changes: [
      "Al elegir manualmente un capítulo o versículo, la Biblia conserva el capítulo completo y centra el versículo elegido.",
    ],
  },
  {
    version: "10.11.43",
    title: "Fondos y videos de reunión con ajuste independiente",
    publishedAt: "2026-09-26T00:00:00Z",
    changes: [
      "Los fondos ocupan toda la salida, mientras que los videos de reuniones conservan su resolución y proporción original.",
    ],
  },
  {
    version: "10.11.42",
    title: "Fondos ajustados al marco completo",
    publishedAt: "2026-09-26T00:00:00Z",
    changes: [
      "Los fondos de imagen y video se ajustan al tamaño de salida completo sin recortarse, aun con otra resolución.",
    ],
  },
  {
    version: "10.11.41",
    title: "Fondos completos y control remoto de video confiable",
    publishedAt: "2026-09-26T00:00:00Z",
    changes: [
      "Los fondos de imagen y video conservan la imagen completa al proyectarse, incluso con otra proporción de pantalla.",
      "Se estabilizó Detener y Reproducir en el control remoto y se retiró temporalmente el adelanto de video.",
    ],
  },
  {
    version: "10.11.20",
    title: "Actualizaciones visibles y fondos Openverse más confiables",
    publishedAt: "2026-09-19T00:00:00Z",
    changes: [
      "El sistema comprueba actualizaciones al iniciar y muestra un aviso flotante con acceso directo al actualizador cuando hay una versión pendiente.",
      "La búsqueda de fondos en Openverse reintenta automáticamente las conexiones anónimas rechazadas temporalmente, sin pedir cuentas ni claves.",
      "Se mantienen las mejoras de versículos largos, anuncios y controles de reuniones incluidas en esta actualización.",
    ],
  },
  {
    version: "10.11.16",
    title: "Fondos compactos, videos compatibles y control remoto estable",
    publishedAt: "2026-09-18T15:30:00Z",
    changes: [
      "La biblioteca de Fondos estrena un encabezado compacto, miniaturas más pequeñas y desplazamiento adaptable sin botones recortados.",
      "Los videos MPG, AVI, MOV y otros formatos no compatibles se convierten automáticamente a MP4 al agregarlos a una reunión.",
      "Los videos antiguos de reuniones se actualizan en segundo plano, conservando el archivo original.",
      "La app remota mantiene mejor la conexión al volver desde segundo plano e incorpora navegación clara entre estrofas.",
      "El modo colaborador se adapta a pantallas más pequeñas sin dejar controles fuera de alcance.",
    ],
  },
  {
    version: "10.11.15",
    title: "Biblioteca de fondos preparada para colecciones grandes",
    publishedAt: "2026-09-18T13:05:00Z",
    changes: [
      "La grilla de Fondos utiliza todo el alto disponible y puede desplazarse correctamente al importar carpetas con muchos archivos.",
      "El encabezado, el buscador y el botón para agregar fondos permanecen accesibles mientras se recorre la colección.",
      "Las tarjetas que todavía están fuera de pantalla se renderizan de forma diferida para mantener fluida la biblioteca.",
    ],
  },
  {
    version: "10.11.14",
    title: "Control total móvil y fondos libres sin claves",
    publishedAt: "2026-09-18T12:30:00Z",
    changes: [
      "App · Control total habilita temporalmente las canciones del orden del culto en el teléfono, con selección de estrofas y control en vivo.",
      "El permiso de canciones se valida en el servidor, se actualiza inmediatamente en los teléfonos conectados y vuelve a quedar apagado al reiniciar FL Proyector.",
      "La búsqueda de fondos usa Openverse sin cuentas ni claves y permite guardar imágenes grandes con licencias libres y sus datos de atribución.",
      "El APK Android corrige la pantalla negra mediante aceleración gráfica, navegación WebView estable y caché renovada.",
      "La aplicación web remota evita páginas antiguas almacenadas y muestra un aviso claro cuando la computadora no está disponible.",
    ],
  },
  {
    version: "10.11.13",
    title: "Acceso directo a la clave de Pexels",
    publishedAt: "2026-09-17T20:52:12Z",
    changes: [
      "El botón Obtener clave abre correctamente la página oficial de Pexels en el navegador predeterminado de Windows.",
      "La lista segura de enlaces externos admite Pexels y sus subdominios sin permitir direcciones ajenas.",
      "Si Windows no puede abrir el navegador, la pantalla informa la dirección que se debe visitar manualmente.",
    ],
  },
  {
    version: "10.11.12",
    title: "Conexión con Pexels corregida en Windows",
    publishedAt: "2026-09-17T18:20:20Z",
    changes: [
      "La validación de Pexels usa una conexión HTTPS nativa que conserva correctamente el encabezado de autorización en Windows.",
      "Las claves pegadas con espacios invisibles, comillas, el prefijo Bearer o el encabezado Authorization se limpian automáticamente.",
      "Los mensajes distinguen una clave rechazada, una cuenta sin acceso, el límite de consultas y los errores temporales del servidor.",
      "La búsqueda de videos utiliza el endpoint vigente de Pexels para evitar incompatibilidades futuras.",
      "La pantalla de configuración aclara exactamente qué parte de la clave debe copiarse.",
    ],
  },
  {
    version: "10.11.11",
    title: "Fondos desde Pexels integrados en la biblioteca",
    publishedAt: "2026-09-17T16:18:22Z",
    changes: [
      "Agregar fondos ahora permite elegir entre archivos del disco o buscar recursos desde un servidor.",
      "La integración con Pexels busca imágenes y videos y permite filtrar los resultados por orientación.",
      "Cada resultado muestra vista previa, autor, resolución y duración antes de guardarlo.",
      "Los recursos elegidos se descargan en la biblioteca local y reciben etiquetas automáticas para encontrarlos rápidamente.",
      "La clave de Pexels se valida una sola vez y se guarda protegida localmente en la computadora.",
      "Las descargas interrumpidas ya no pueden registrar imágenes o videos incompletos en la biblioteca.",
    ],
  },
  {
    version: "10.11.10",
    title: "Proyección estable y aplicación móvil más confiable",
    publishedAt: "2026-09-16T17:46:06Z",
    changes: [
      "La referencia bíblica reserva un espacio independiente y ya no queda cortada ni superpuesta con el versículo en pantallas Full HD.",
      "Los cambios rápidos de diapositiva de PowerPoint se agrupan y ejecutan en modo presentación para evitar bloqueos o mostrar la interfaz del operador.",
      "La salida de proyección se recupera automáticamente si su proceso deja de responder y permanece oculta durante desconexiones momentáneas del monitor.",
      "Al cerrar FL Proyector también se cierran las salidas secundaria y tercera, la captura en vivo y las ventanas auxiliares.",
      "FL Remoto incorpora manifiesto, iconos y caché PWA completos, además de un instalador Android directo cuando el navegador no admite la instalación web.",
      "La navegación remota de PowerPoint acepta comandos mientras todavía se está detectando la cantidad total de diapositivas.",
    ],
  },
  {
    version: "10.11.8",
    title: "Colaboración y lectura en vivo más completas",
    publishedAt: "2026-09-14T19:52:07Z",
    changes: [
      "Las estrofas pueden editarse, dividirse o eliminarse individualmente desde el orden de la reunión.",
      "El colaborador puede corregir canciones, dividir estrofas y agregar canciones a la reunión; los cambios activos se reflejan sin interrumpir la proyección.",
      "La lectura en vivo por QR limpia su contenido al usar Limpiar texto, Pantalla negra o Mostrar logo.",
      "Se añadió una captura desde el celular para guardar o compartir solamente el versículo, la letra o la diapositiva visible.",
      "PowerPoint se transmite como imagen JPEG optimizada incluso con la salida física cerrada, con reintentos, deduplicación y compresión adaptativa.",
      "Se corrigieron las transiciones de videos para que se quiten del aire al primer intento y no permanezcan como fondo.",
      "El ajuste automático de Biblia y canciones protege el texto contra recortes tanto en la vista previa como en la pantalla proyectada.",
      "El cartel QR incorpora instrucciones más claras, en mayúsculas y con tipografía de alta visibilidad.",
    ],
  },
  {
    version: "10.11.7",
    title: "Canciones más ágiles y controles más claros",
    publishedAt: "2026-09-14T17:28:00Z",
    changes: [
      "Las canciones pueden crearse manualmente o buscarse por título y artista desde el servidor de letras.",
      "La importación reconoce estrofas, estribillos, puentes y otras partes, elimina repeticiones idénticas y aplica colores de identificación sólo dentro del sistema.",
      "Cada estrofa puede editarse, reclasificarse o eliminarse individualmente desde su menú contextual.",
      "El ajuste automático de canciones mide los límites visuales reales y reduce el texto sólo cuando podría quedar cortado en la pantalla.",
      "Se incorporaron categorías de canciones, búsqueda rápida de libros bíblicos y navegación de versículos con el teclado.",
      "La barra lateral puede plegarse y el botón para dejar únicamente el fondo agiliza la operación en vivo.",
      "Los fondos admiten nombres y etiquetas editables con validaciones y mensajes más claros.",
      "Se corrigieron colores, sombras, botones y tarjetas para respetar correctamente los temas claro y oscuro.",
    ],
  },
  {
    version: "10.11.6",
    title: "Lectura en vivo, colaboración y encuadre inteligente",
    publishedAt: "2026-09-14T15:21:10Z",
    changes: [
      "Se incorporó una lectura en vivo por QR para que teléfonos y otros dispositivos sigan canciones y pasajes bíblicos en tiempo real.",
      "El control maestro del QR restaura correctamente el contenido anterior al quitarlo de la proyección.",
      "El modo colaborador permite organizar reuniones, crear y corregir canciones y editar anuncios con sincronización inmediata.",
      "Los videos restauran el fondo al finalizar y se encuadran completos en pantallas 4:3, 16:9 y otras proporciones sin recortarse.",
      "Rellenar pantalla aprovecha mejor el área disponible y reduce sutilmente texto y referencia cuando una tipografía podría quedar cortada.",
      "La división bíblica A/B evita partes innecesarias y protege cada fragmento contra desbordes visuales.",
    ],
  },
  {
    version: "10.11.5",
    title: "Pantallas, diseño y proyección más confiables",
    publishedAt: "2026-09-12T18:00:00Z",
    changes: [
      "Los cambios de monitor principal y tercera pantalla se aplican en vivo, creando, moviendo o cerrando cada salida correctamente.",
      "La relación 16:9, 16:10 o 4:3 y la resolución elegida ahora se respetan en la salida real, manteniendo la ventana de Windows en pantalla completa.",
      "El color sin contenido se muestra también en la pantalla de proyección y se reforzó el uso de márgenes seguros.",
      "Anuncios y referencias incorporan nuevos zócalos, movimientos, fuentes Montserrat y Oswald y sombras consistentes.",
      "Se completó la transmisión de estilos y controles desde el sistema principal y el control remoto.",
    ],
  },
  {
    version: "10.11.4",
    title: "Versículos completos y división A/B inteligente",
    publishedAt: "2026-09-11T16:55:00Z",
    changes: [
      "Los versículos permanecen completos mientras entren físicamente en la pantalla al tamaño elegido.",
      "Los textos que desbordan se dividen una sola vez en dos partes equilibradas: A y B, nunca C o D.",
      "El cálculo considera la resolución real, los márgenes seguros y el espacio reservado para la referencia.",
      "El tamaño preferido de Biblia y canciones ahora admite valores de hasta 200.",
      "Biblia incorpora una protección automática que reduce el texto solo lo indispensable para evitar cortes.",
    ],
  },
  {
    version: "10.11.3",
    title: "Lectura bíblica más clara y estable",
    publishedAt: "2026-09-11T16:33:24Z",
    changes: [
      "El zócalo de referencia mantiene el tamaño configurado aunque cambie la longitud del pasaje.",
      "El texto bíblico utiliza un área independiente y ya no se superpone con la referencia.",
      "Los versículos se dividen solamente cuando superan la cantidad de líneas configurada.",
      "La división llena cada pantalla antes de crear las partes A, B o siguientes, sin cortar palabras.",
    ],
  },
  {
    version: "10.11.2",
    title: "Proyección y trabajo en red más confiables",
    publishedAt: "2026-09-11T14:26:08Z",
    changes: [
      "Se adaptaron los textos bíblicos y las canciones a la resolución real de la pantalla, sin cortar palabras.",
      "Se mejoró la división inteligente de versículos largos y el uso de los márgenes seguros.",
      "Se incorporó la clasificación de estrofas, coros, puentes y otras partes de las canciones.",
      "Se corrigió la restauración del fondo al quitar videos desde el control remoto.",
      "El instalador habilita el modo colaborador en el Firewall de Windows para la red local.",
      "Se eliminó la barra File/Edit/View de Windows y se mejoró el historial de actualizaciones.",
    ],
  },
  {
    version: "10.11.1",
    title: "Control remoto más confiable",
    publishedAt: "2026-09-10T13:34:11Z",
    changes: [
      "Se corrigió el control de reproducción multimedia desde el teléfono.",
      "Se mejoró la reconexión de la app móvil con FL Proyector.",
    ],
  },
  {
    version: "10.11.0",
    title: "Primera versión pública",
    publishedAt: "2026-09-09T20:33:22Z",
    changes: [
      "Se publicó el instalador de Windows en GitHub.",
      "Se incorporó la comprobación y descarga de actualizaciones.",
    ],
  },
];
const hasSingleInstanceLock = app.requestSingleInstanceLock();

if (!hasSingleInstanceLock) app.quit();

// No FL Proyector window uses Electron's default File/Edit/View menu. Applying
// this to every BrowserWindow prevents the menu from returning after pressing
// Alt or when a secondary window is created on Windows.
app.on("browser-window-created", (_event, window) => {
  window.setAutoHideMenuBar(true);
  window.setMenuBarVisibility(false);
  window.setMenu(null);
});

const rendererUrl = (route = "") =>
  process.env.VITE_DEV_SERVER_URL
    ? `${process.env.VITE_DEV_SERVER_URL}${route ? `#/${route}` : ""}`
    : pathToFileURL(join(app.getAppPath(), "dist/index.html")).toString() +
      (route ? `#/${route}` : "");

function publishUpdateStatus(patch: Partial<UpdateStatus>) {
  updateStatus = { ...updateStatus, ...patch };
  if (controlWindow && !controlWindow.isDestroyed())
    controlWindow.webContents.send("updates:status", updateStatus);
  return updateStatus;
}

async function githubUpdateRepository() {
  let repository = process.env.FL_UPDATE_REPOSITORY?.trim() || "";
  if (!repository) {
    try {
      const metadata = JSON.parse(
        await readFile(join(app.getAppPath(), "package.json"), "utf8"),
      ) as { repository?: string | { url?: string } };
      repository =
        typeof metadata.repository === "string"
          ? metadata.repository
          : metadata.repository?.url || "";
    } catch {
      repository = "";
    }
  }
  const normalized = repository
    .replace(/^git\+/, "")
    .replace(/\.git$/, "")
    .replace(/\/$/, "");
  const match = normalized.match(
    /(?:github\.com[/:])?([^/:\s]+)\/([^/\s]+)$/i,
  );
  return match ? { owner: match[1], repo: match[2] } : null;
}

async function getReleaseHistory(): Promise<ReleaseHistoryEntry[]> {
  const repository = await githubUpdateRepository();
  if (!repository) return bundledReleaseHistory;
  try {
    const response = await net.fetch(
      `https://api.github.com/repos/${repository.owner}/${repository.repo}/releases`,
      {
        headers: {
          Accept: "application/vnd.github+json",
          "User-Agent": "FL-Proyector",
        },
      },
    );
    if (!response.ok) return bundledReleaseHistory;
    const releases = (await response.json()) as Array<{
      tag_name?: string;
      name?: string;
      published_at?: string;
      body?: string;
      draft?: boolean;
      prerelease?: boolean;
    }>;
    const history = releases
      .filter((release) => !release.draft && !release.prerelease && release.tag_name)
      .map((release): ReleaseHistoryEntry => {
        const version = String(release.tag_name).replace(/^v/i, "");
        const bundled = bundledReleaseHistory.find((item) => item.version === version);
        const changes = String(release.body || "")
          .split(/\r?\n/)
          .map((line) => line.trim().replace(/^[-*]\s+/, ""))
          .filter(
            (line) =>
              Boolean(line) &&
              !/^#+\s/.test(line) &&
              !/^\*\*Full Changelog\*\*/i.test(line),
          );
        return {
          version,
          title: bundled?.title || release.name || `Versión ${version}`,
          publishedAt: release.published_at || bundled?.publishedAt || null,
          changes: bundled?.changes || (changes.length ? changes : ["Mejoras generales del sistema."]),
        };
      });
    return history.length ? history : bundledReleaseHistory;
  } catch {
    return bundledReleaseHistory;
  }
}

async function configureAutoUpdater() {
  if (updaterConfigured) return true;
  const repository = await githubUpdateRepository();
  autoUpdater.autoDownload = false;
  autoUpdater.autoInstallOnAppQuit = true;
  autoUpdater.allowPrerelease = false;
  // Published installers include app-update.yml. A repository override is
  // useful for local release testing but is not required in production.
  if (repository) autoUpdater.setFeedURL({ provider: "github", ...repository });
  updaterConfigured = true;
  return true;
}

/**
 * Actualización en Mac. La app se firma "ad-hoc" (sin certificado de Apple)
 * y el actualizador estándar (Squirrel.Mac) exige que la versión nueva tenga
 * la misma firma que la instalada: con firmas ad-hoc eso nunca se cumple y la
 * actualización fallaba. Acá se descarga el ZIP publicado, se descomprime con
 * ditto y, al instalar, un script reemplaza la app y la vuelve a abrir.
 */
let macDownloadedApp: string | null = null;

async function macUpdateZipUrl(version: string) {
  const repository = await githubUpdateRepository();
  if (!repository) throw new Error("Falta el repositorio de actualizaciones.");
  const base = `https://github.com/${repository.owner}/${repository.repo}/releases/download/v${version}`;
  const response = await net.fetch(`${base}/latest-mac.yml`);
  if (!response.ok) throw new Error(`No se encontró la información de la versión ${version} para Mac.`);
  const yml = await response.text();
  const urls = [...yml.matchAll(/url:\s*(.+?-mac\.zip)\s*$/gm)].map((match) => match[1].trim());
  const arch = process.arch === "arm64" ? "arm64" : "x64";
  const chosen =
    urls.find((url) => url.includes(arch)) ??
    (arch === "arm64" ? urls.find((url) => !url.includes("x64")) : urls.find((url) => !url.includes("arm64")));
  if (!chosen)
    throw new Error(
      arch === "x64"
        ? "Esta versión se publicó solo para Mac con Apple Silicon (M1 o posterior)."
        : "La versión publicada no incluye el archivo para Mac.",
    );
  return `${base}/${chosen.split("/").map(encodeURIComponent).join("/")}`;
}

async function downloadMacUpdate(version: string) {
  const url = await macUpdateZipUrl(version);
  const folder = join(tmpdir(), `fl-proyector-update-${version}`);
  await rm(folder, { recursive: true, force: true });
  await mkdir(folder, { recursive: true });
  const zipPath = join(folder, "update.zip");
  // Versiones anteriores se publicaron con un espacio en el nombre, que
  // GitHub reemplaza por un punto ("Fl.Proyector-…"): se prueban ambas.
  let response = await net.fetch(url);
  if (response.status === 404) response = await net.fetch(url.replace(/Fl-Proyector-/, "Fl.Proyector-"));
  if (!response.ok || !response.body) throw new Error(`No se pudo descargar (${response.status}).`);
  const total = Number(response.headers.get("content-length") || 0);
  let received = 0;
  const reader = response.body.getReader();
  const output = createWriteStream(zipPath);
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      received += value.byteLength;
      if (!output.write(value)) await new Promise((resolve) => output.once("drain", resolve));
      if (total)
        publishUpdateStatus({
          state: "downloading",
          progress: Math.max(0, Math.min(99, Math.round((received / total) * 100))),
          message: "Descargando la actualización…",
        });
    }
  } finally {
    await new Promise<void>((resolve) => output.end(() => resolve()));
  }
  const extracted = join(folder, "app");
  await new Promise<void>((resolve, reject) => {
    const child = spawn("/usr/bin/ditto", ["-x", "-k", zipPath, extracted]);
    child.once("error", reject);
    child.once("close", (code) => (code === 0 ? resolve() : reject(new Error(`No se pudo descomprimir (código ${code}).`))));
  });
  const bundle = (await readdir(extracted)).find((name) => name.endsWith(".app"));
  if (!bundle) throw new Error("La descarga no contiene la aplicación.");
  macDownloadedApp = join(extracted, bundle);
  publishUpdateStatus({
    state: "downloaded",
    availableVersion: version,
    progress: 100,
    message: "La actualización está descargada. Instalála para terminar.",
  });
}

async function installMacUpdate() {
  if (!macDownloadedApp) return false;
  // .../Fl Proyector.app/Contents/MacOS/Fl Proyector → .../Fl Proyector.app
  const target = join(app.getPath("exe"), "..", "..", "..");
  if (!target.endsWith(".app")) throw new Error("No se encontró la aplicación instalada.");
  const script = join(tmpdir(), "fl-proyector-install.sh");
  await writeFile(
    script,
    `#!/bin/bash
PID=${process.pid}
TARGET=${JSON.stringify(target)}
NEW=${JSON.stringify(macDownloadedApp)}
while kill -0 "$PID" 2>/dev/null; do sleep 0.3; done
rm -rf "$TARGET.old"
if mv "$TARGET" "$TARGET.old" && /usr/bin/ditto "$NEW" "$TARGET"; then
  rm -rf "$TARGET.old"
else
  rm -rf "$TARGET"; mv "$TARGET.old" "$TARGET"
fi
/usr/bin/xattr -dr com.apple.quarantine "$TARGET" 2>/dev/null
/usr/bin/open "$TARGET"
`,
    { mode: 0o755 },
  );
  spawn("/bin/bash", [script], { detached: true, stdio: "ignore" }).unref();
  setImmediate(() => app.quit());
  return true;
}

function registerAutoUpdaterEvents() {
  autoUpdater.on("update-available", (info) => {
    publishUpdateStatus({
      state: "available",
      availableVersion: info.version,
      progress: null,
      message: `La versión ${info.version} está lista para descargar.`,
    });
  });
  autoUpdater.on("update-not-available", () => {
    publishUpdateStatus({
      state: "current",
      availableVersion: null,
      progress: null,
      message: "No hay una versión nueva para instalar.",
    });
  });
  autoUpdater.on("download-progress", (progress) => {
    publishUpdateStatus({
      state: "downloading",
      progress: Math.max(0, Math.min(100, Math.round(progress.percent))),
      message: "Descargando la actualización…",
    });
  });
  autoUpdater.on("update-downloaded", (info) => {
    publishUpdateStatus({
      state: "downloaded",
      availableVersion: info.version,
      progress: 100,
      message: "La actualización está descargada. Instalála para terminar.",
    });
  });
  autoUpdater.on("error", (error) => {
    publishUpdateStatus({
      state: "error",
      progress: null,
      message: `No se pudo actualizar: ${error.message}`,
    });
  });
}

function mergeState(patch: ProjectionPatch) {
  if (
    patch.video?.playing === true &&
    patch.video.loop === false &&
    state.video.loop !== false
  )
    videoReturnBackground = { ...state.background };
  if (patch.video?.loop === true) videoReturnBackground = null;
  const previousPresentation = state.presentation;
  // Poner otro contenido al aire saca la captura de ventana.
  if (
    !patch.capture &&
    state.capture?.visible &&
    (patch.text?.visible === true ||
      patch.presentation?.visible === true ||
      (patch.background?.url !== undefined && patch.background.url !== state.background.url))
  )
    patch = { ...patch, capture: { visible: false } };
  // Una imagen nueva empieza siempre sin zoom.
  if (
    patch.background &&
    patch.background.url !== undefined &&
    patch.background.url !== state.background.url &&
    patch.background.zoom === undefined
  )
    patch = { ...patch, background: { ...patch.background, zoom: undefined } };
  if (
    patch.presentation &&
    patch.presentation.url !== undefined &&
    patch.presentation.url !== state.presentation.url &&
    patch.presentation.zoom === undefined
  )
    patch = { ...patch, presentation: { ...patch.presentation, zoom: undefined } };
  state = {
    ...state,
    ...patch,
    background: { ...state.background, ...patch.background },
    text: { ...state.text, ...patch.text },
    lowerThird: { ...state.lowerThird, ...patch.lowerThird },
    presentation: { ...state.presentation, ...patch.presentation },
    video: { ...state.video, ...patch.video },
    bibleStyle: { ...state.bibleStyle, ...patch.bibleStyle },
    songStyle: { ...state.songStyle, ...patch.songStyle },
    church: { ...state.church, ...patch.church },
    timer: { ...state.timer, ...patch.timer },
    clock: { ...state.clock, ...patch.clock },
    alert: { ...state.alert, ...patch.alert },
    capture: { ...initialProjectionState.capture, ...state.capture, ...patch.capture },
    outputViewport: { ...state.outputViewport, ...patch.outputViewport },
  };
  if (
    patch.outputViewport &&
    liveAudienceWindow &&
    !liveAudienceWindow.isDestroyed()
  )
    liveAudienceWindow.setContentSize(
      Math.max(320, Math.round(state.outputViewport.width)),
      Math.max(240, Math.round(state.outputViewport.height)),
    );
  if (
    !state.video.loop &&
    state.video.playing &&
    patch.video?.playing === undefined &&
    patch.video?.commandId === undefined &&
    state.video.duration > 0 &&
    state.video.duration - state.video.currentTime <= 0.45 &&
    !videoFinishScheduled
  ) {
    videoFinishScheduled = true;
    setImmediate(() => {
      videoFinishScheduled = false;
      finishVideoPlayback();
    });
  }
  syncNativePowerPoint(previousPresentation);
  const liveState = currentLiveState();
  if (controlWindow && !controlWindow.isDestroyed()) {
    controlWindow.webContents.send("projection:state", state);
    controlWindow.webContents.send("projection:live-state", liveState);
  }
  for (const win of [projectionWindow, thirdProjectionWindow, liveAudienceWindow])
    if (win && !win.isDestroyed())
      win.webContents.send("projection:state", liveState);
  if (previewProjectionWindow && !previewProjectionWindow.isDestroyed())
    previewProjectionWindow.webContents.send("projection:state", previewState ?? state);
  if (floatingPreviewWindow && !floatingPreviewWindow.isDestroyed())
    floatingPreviewWindow.webContents.send("projection:state", previewState ?? state);
  remoteServer?.broadcast(liveState);
  scheduleLiveAudienceFrame();
}

function wantsNativePowerPoint(presentation: ProjectionState["presentation"]) {
  return (
    NativePowerPoint.supported() &&
    presentation.visible &&
    !!presentation.path &&
    POWERPOINT_EXTENSIONS.test(presentation.path) &&
    !presentation.previewSlides?.length &&
    !nativeShowFailures.has(presentation.path) &&
    database.getDisplaySettings().presentationEngine !== "builtin" &&
    // Sin monitor de proyección, PowerPoint taparía la pantalla del operador.
    !!projectionTargets(database.getDisplaySettings()).mainTarget
  );
}

/**
 * Mantiene el PowerPoint instalado en sintonía con el estado de proyección:
 * lo abre al poner una presentación al aire, le pasa Siguiente/Anterior/Ir a,
 * y lo cierra cuando la presentación sale del aire.
 */
function syncNativePowerPoint(previous: ProjectionState["presentation"]) {
  const current = state.presentation;
  const wanted = wantsNativePowerPoint(current);
  if (nativeShow && (!wanted || nativeShow.path !== current.path)) stopNativePowerPoint();
  if (!wanted) {
    if (current.native) state.presentation = { ...current, native: false };
    return;
  }
  if (!nativeShow) {
    startNativePowerPoint(current);
    state.presentation = { ...current, native: true };
    return;
  }
  if (!current.native) state.presentation = { ...current, native: true };
  applyNativeCover();
  const navigationId = Number(current.navigationId || 0);
  if (navigationId !== nativeShow.navigationId) {
    nativeShow.navigationId = navigationId;
    if (current.navigationDirection === -1) nativeShow.controller.previous();
    else nativeShow.controller.next();
  } else if (
    current.slideIndex !== previous.slideIndex &&
    current.slideIndex + 1 !== nativeShow.slide
  ) {
    nativeShow.controller.goTo(current.slideIndex + 1);
  }
}

function startNativePowerPoint(presentation: ProjectionState["presentation"]) {
  const path = presentation.path!;
  const settings = database.getDisplaySettings();
  const target = projectionTargets(settings).mainTarget ?? screen.getPrimaryDisplay();
  // PowerPoint trabaja en píxeles físicos; Electron entrega píxeles lógicos.
  const physical =
    process.platform === "win32" ? screen.dipToScreenRect(null, target.bounds) : target.bounds;
  const controller = new NativePowerPoint({
    onReady: (slideCount) => {
      if (nativeShow?.controller !== controller) return;
      mergeState({ presentation: { slideCount } });
      // El foco vuelve al operador para que el teclado siga funcionando.
      setTimeout(() => {
        if (controlWindow && !controlWindow.isDestroyed()) controlWindow.focus();
      }, 400);
    },
    onSlide: (slideNumber) => {
      if (nativeShow?.controller !== controller) return;
      nativeShow.slide = slideNumber;
      // Después de la última diapositiva PowerPoint muestra la pantalla
      // negra final (posición = total + 1): el operador sigue en la última.
      const total = state.presentation.slideCount || slideNumber;
      const index = Math.max(0, Math.min(total, slideNumber) - 1);
      if (state.presentation.slideIndex !== index)
        mergeState({ presentation: { slideIndex: index } });
    },
    onEnded: (reason, message) => {
      if (nativeShow?.controller !== controller) return;
      restoreProjectorAfterNative();
      nativeShow = null;
      if (reason === "error") {
        // Sin PowerPoint (o archivo que no abre): sigue con el visor incorporado.
        console.warn("PowerPoint no pudo mostrar la presentación:", message);
        nativeShowFailures.add(path);
        if (state.presentation.path === path) mergeState({ presentation: { native: false } });
        if (controlWindow && !controlWindow.isDestroyed())
          void dialog.showMessageBox(controlWindow, {
            type: "warning",
            title: "PowerPoint",
            message: "No se pudo abrir la presentación con PowerPoint.",
            detail: `${message ?? "Error desconocido."}\n\nSe muestra con el visor incorporado; algunas animaciones pueden verse simplificadas.`,
          });
      } else if (state.presentation.path === path && state.presentation.visible) {
        // El operador cerró la presentación desde PowerPoint (Esc).
        mergeState({ presentation: { visible: false, native: false } });
      }
    },
  });
  nativeShow = {
    controller,
    path,
    slide: 1,
    navigationId: Number(presentation.navigationId || 0),
    hidProjector: false,
  };
  applyNativeCover();
  void controller.start(path, physical, app.getPath("temp")).catch((error) => {
    if (nativeShow?.controller === controller) {
      nativeShow = null;
      restoreProjectorAfterNative();
      nativeShowFailures.add(path);
      mergeState({ presentation: { native: false } });
    }
    console.warn("No se pudo iniciar PowerPoint", error);
  });
}

/**
 * La ventana del proyector está siempre encima (nivel protector de pantalla).
 * Mientras PowerPoint muestra la presentación se oculta; vuelve a aparecer
 * encima si el operador pone la pantalla en negro o el logo.
 */
function applyNativeCover() {
  if (!nativeShow) return;
  const win = projectionWindow;
  if (!win || win.isDestroyed()) return;
  const cover = state.blackout || state.logo;
  if (cover && nativeShow.hidProjector) {
    nativeShow.hidProjector = false;
    restoreProjectorAfterNative(true);
  } else if (!cover && !nativeShow.hidProjector && win.isVisible()) {
    win.setAlwaysOnTop(false);
    win.hide();
    nativeShow.hidProjector = true;
    nativeShow.controller.bringToFront();
  }
}

function stopNativePowerPoint() {
  if (!nativeShow) return;
  const show = nativeShow;
  nativeShow = null;
  show.controller.stop();
  if (show.hidProjector) restoreProjectorAfterNative(true);
}

function restoreProjectorAfterNative(force = false) {
  if (!force && nativeShow && !nativeShow.hidProjector) return;
  const win = projectionWindow;
  if (!win || win.isDestroyed() || win.isVisible()) return;
  win.showInactive();
  applyDisplaySettingsToWindow(
    win,
    projectionTargets(database.getDisplaySettings()).mainTarget,
    database.getDisplaySettings(),
  );
}

/**
 * Ventanas y pantallas que se pueden proyectar. Se excluyen las ventanas de
 * FL Proyector y el monitor del proyector (capturarlo crearía un efecto
 * espejo infinito).
 */
async function listCaptureSources(): Promise<CaptureSource[]> {
  // Ventanas y pantallas se piden por separado: si una de las dos falla en
  // algún equipo, la otra lista igual aparece.
  const request = (type: "window" | "screen") =>
    desktopCapturer
      .getSources({ types: [type], thumbnailSize: { width: 320, height: 180 }, fetchWindowIcons: type === "window" })
      .catch((error) => {
        console.warn(`No se pudieron listar las fuentes (${type})`, error);
        return [] as Electron.DesktopCapturerSource[];
      });
  const [windowSources, screenSources] = await Promise.all([request("window"), request("screen")]);
  const sources = [...windowSources, ...screenSources];
  console.info(`Captura: ${windowSources.length} ventanas, ${screenSources.length} pantallas`);
  const ownIds = new Set(
    BrowserWindow.getAllWindows()
      .filter((win) => !win.isDestroyed())
      .map((win) => {
        try {
          return win.getMediaSourceId();
        } catch {
          return "";
        }
      }),
  );
  const projectorDisplay = projectionTargets(database.getDisplaySettings()).mainTarget;
  return sources
    .filter((source) => !ownIds.has(source.id))
    .filter((source) => !(projectorDisplay && source.display_id === String(projectorDisplay.id)))
    .filter((source) => source.name.trim() !== "")
    .map((source) => ({
      id: source.id,
      name: source.id.startsWith("screen:") ? screenLabel(source) : source.name,
      kind: source.id.startsWith("screen:") ? ("screen" as const) : ("window" as const),
      thumbnail: source.thumbnail.isEmpty() ? "" : source.thumbnail.toDataURL(),
      icon: source.appIcon && !source.appIcon.isEmpty() ? source.appIcon.toDataURL() : null,
    }));
}

function screenLabel(source: Electron.DesktopCapturerSource) {
  const display = screen.getAllDisplays().find((value) => String(value.id) === source.display_id);
  return display
    ? `Pantalla ${display.label || source.name} (${display.size.width} × ${display.size.height})`
    : source.name;
}

/**
 * Entrega a getDisplayMedia la ventana elegida por el operador, sin mostrar
 * el selector del sistema. Solo responde a las ventanas de FL Proyector.
 */
function installCaptureHandler() {
  session.defaultSession.setDisplayMediaRequestHandler(async (_request, callback) => {
    try {
      const wanted = state.capture.sourceId;
      if (!wanted) return callback({});
      const sources = await desktopCapturer.getSources({
        types: ["window", "screen"],
        thumbnailSize: { width: 0, height: 0 },
      });
      const source =
        sources.find((value) => value.id === wanted) ??
        sources.find((value) => value.name === state.capture.name);
      if (!source) return callback({});
      callback({ video: source });
    } catch (error) {
      console.warn("No se pudo iniciar la captura", error);
      callback({});
    }
  });
}

function currentLiveState() {
  return projectionFrozen && frozenProjectionState
    ? frozenProjectionState
    : state;
}

function publishFreezeStatus() {
  if (!controlWindow || controlWindow.isDestroyed()) return;
  controlWindow.webContents.send("projection:freeze-status", projectionFrozen);
  controlWindow.webContents.send("projection:live-state", currentLiveState());
}

function setProjectionFrozen(frozen: boolean) {
  if (frozen === projectionFrozen) return projectionFrozen;
  if (frozen) {
    frozenProjectionState = structuredClone(state);
    projectionFrozen = true;
  } else {
    projectionFrozen = false;
    frozenProjectionState = null;
    const liveState = currentLiveState();
    for (const win of [projectionWindow, thirdProjectionWindow, liveAudienceWindow])
      if (win && !win.isDestroyed())
        win.webContents.send("projection:state", liveState);
    remoteServer?.broadcast(liveState);
    scheduleLiveAudienceFrame();
  }
  publishFreezeStatus();
  return projectionFrozen;
}

function scheduleLiveAudienceFrame() {
  const liveState = currentLiveState();
  if (!remoteServer?.needsLiveFrame(liveState)) {
    if (liveAudienceCaptureTimer) clearTimeout(liveAudienceCaptureTimer);
    if (liveAudienceCaptureRetryTimer)
      clearTimeout(liveAudienceCaptureRetryTimer);
    liveAudienceCaptureTimer = null;
    liveAudienceCaptureRetryTimer = null;
    return;
  }
  if (liveAudienceCaptureTimer) clearTimeout(liveAudienceCaptureTimer);
  if (liveAudienceCaptureRetryTimer)
    clearTimeout(liveAudienceCaptureRetryTimer);
  liveAudienceCaptureRetryTimer = null;
  // Trailing throttle: several rapid slide changes produce one capture of the
  // final frame, never a queue of obsolete JPEGs.
  liveAudienceCaptureTimer = setTimeout(async () => {
    liveAudienceCaptureTimer = null;
    await captureLiveAudienceFrame();
    const capturedState = currentLiveState();
    if (!capturedState.presentation.visible) return;
    const presentationKey = `${capturedState.presentation.url}|${capturedState.presentation.navigationId}`;
    let retries = 2;
    const retry = () => {
      liveAudienceCaptureRetryTimer = setTimeout(async () => {
        liveAudienceCaptureRetryTimer = null;
        if (
          !remoteServer?.needsLiveFrame(currentLiveState()) ||
          `${currentLiveState().presentation.url}|${currentLiveState().presentation.navigationId}` !==
            presentationKey
        )
          return;
        await captureLiveAudienceFrame();
        retries -= 1;
        if (retries > 0) retry();
      }, 1400);
    };
    retry();
  }, 500);
}

/**
 * With an exact-size LED output the projection window is larger than the
 * canvas (e.g. 1536×512 inside 1920×1080). Capture only the canvas so viewers
 * do not receive the unused black part of the signal.
 */
function liveCaptureRect(win: BrowserWindow): Electron.Rectangle | undefined {
  const settings = database.getDisplaySettings();
  const placement = settings.outputPlacement ?? "fit";
  if (placement === "fit") return undefined;
  const { width, height } = state.outputViewport;
  const x = placement === "offset" ? Math.max(0, Math.round(Number(settings.outputOffsetX) || 0)) : 0;
  const y = placement === "offset" ? Math.max(0, Math.round(Number(settings.outputOffsetY) || 0)) : 0;
  const [contentWidth, contentHeight] = win.getContentSize();
  // Same fallback as ProjectionPage: if the canvas does not fit, the page is
  // in fitted mode and the whole window is the projection.
  if (x + width > contentWidth + 1 || y + height > contentHeight + 1) return undefined;
  return { x, y, width: Math.round(width), height: Math.round(height) };
}

async function captureLiveAudienceFrame() {
  if (!remoteServer?.needsLiveFrame(currentLiveState())) return;
  const source = projectionWindow && !projectionWindow.isDestroyed()
    ? projectionWindow
    : thirdProjectionWindow && !thirdProjectionWindow.isDestroyed()
      ? thirdProjectionWindow
      : liveAudienceWindow && !liveAudienceWindow.isDestroyed()
        ? liveAudienceWindow
        : null;
  if (!source) return;
  try {
    const captured = await source.webContents.capturePage(liveCaptureRect(source));
    const size = captured.getSize();
    const resized = size.width > 960
      ? captured.resize({ width: 960, quality: "good" })
      : captured;
    const quality = remoteServer.getLiveAudienceStatus().viewers > 50 ? 40 : 50;
    remoteServer.broadcastLiveFrame(resized.toJPEG(quality));
  } catch (error) {
    console.error("[live-audience] no se pudo capturar la salida", error);
  }
}

function projectionViewport(settings: DisplaySettings) {
  const { mainTarget } = projectionTargets(settings);
  const target = mainTarget ?? screen.getPrimaryDisplay();
  const floatingPreview = !mainTarget;
  const requested =
    settings.resolution === "display"
      ? null
      : settings.resolution.split("x").map(Number);
  let width = requested
    ? Math.min(requested[0], target.bounds.width)
    : floatingPreview
      ? Math.min(960, target.bounds.width)
      : target.bounds.width;
  let height = requested
    ? Math.min(requested[1], target.bounds.height)
    : floatingPreview
      ? Math.min(540, target.bounds.height)
      : target.bounds.height;
  const ratio = fixedAspectRatio(settings.aspectRatio);
  if (ratio) {
    if (width / height > ratio) width = height * ratio;
    else height = width / ratio;
  }
  return {
    width: Math.max(1, Math.round(width)),
    height: Math.max(1, Math.round(height)),
    scaleFactor: target.scaleFactor || 1,
  };
}

function projectionTargets(settings: DisplaySettings) {
  const displays = screen.getAllDisplays();
  const primary = screen.getPrimaryDisplay();
  const mainTarget =
    displays.find((display) => display.id === settings.mainDisplayId) ??
    displays.find((display) => display.id !== primary.id);
  // With no external monitor, automatic mode opens a floating preview on the
  // primary display. That display is still occupied and cannot be reused as a
  // third projection output.
  const occupiedMainId = mainTarget?.id ?? primary.id;
  const thirdTarget = settings.thirdDisplayEnabled
    ? displays.find(
        (display) =>
          display.id === settings.thirdDisplayId &&
          display.id !== primary.id &&
          display.id !== occupiedMainId,
      )
    : undefined;
  const previewTarget = settings.previewEnabled
    ? displays.find(
        (display) =>
          display.id === settings.previewDisplayId &&
          display.id !== primary.id &&
          display.id !== occupiedMainId &&
          display.id !== thirdTarget?.id,
      )
    : undefined;
  return { mainTarget, thirdTarget, previewTarget };
}

async function createControlWindow() {
  controlWindow = new BrowserWindow({
    width: 1440,
    height: 920,
    minWidth: 1120,
    minHeight: 720,
    backgroundColor: "#090b10",
    title: "Fl Proyector",
    autoHideMenuBar: true,
    webPreferences: {
      preload: join(app.getAppPath(), "electron/preload.cjs"),
      contextIsolation: true,
      nodeIntegration: false,
    },
  });
  controlWindow.setMenu(null);
  controlWindow.setMenuBarVisibility(false);
  controlWindow.setAutoHideMenuBar(true);
  controlWindow.webContents.on("context-menu", (_event, params) => {
    if (!params.isEditable) return;
    Menu.buildFromTemplate([
      { role: "cut" },
      { role: "copy" },
      { role: "paste" },
      { type: "separator" },
      { role: "selectAll" },
    ]).popup({ window: controlWindow ?? undefined });
  });
  controlWindow.on("closed", () => {
    controlWindow = null;
    // Hidden/cross-display windows otherwise keep Electron alive and can
    // leave a frozen frame on the projector after the operator closes FL.
    for (const auxiliary of [
      projectionWindow,
      thirdProjectionWindow,
      previewProjectionWindow,
      floatingPreviewWindow,
      liveAudienceWindow,
      tagsDialogWindow,
    ])
      if (auxiliary && !auxiliary.isDestroyed()) auxiliary.destroy();
    projectionWindow = null;
    thirdProjectionWindow = null;
    previewProjectionWindow = null;
    floatingPreviewWindow = null;
    previewState = null;
    projectionFrozen = false;
    frozenProjectionState = null;
    liveAudienceWindow = null;
    tagsDialogWindow = null;
    projectionDisplayId = null;
  });
  // La interfaz se adapta a la pantalla: en HD y Full HD se achica para que
  // todo entre con espacio; en 2K y 4K queda a tamaño normal.
  controlWindow.webContents.on("did-finish-load", applyInterfaceScale);
  let scaleTimer: NodeJS.Timeout | null = null;
  const rescale = () => {
    if (scaleTimer) clearTimeout(scaleTimer);
    scaleTimer = setTimeout(applyInterfaceScale, 250);
  };
  controlWindow.on("moved", rescale);
  controlWindow.on("enter-full-screen", rescale);
  await controlWindow.loadURL(rendererUrl());
}

/** Factor automático según el área útil del monitor (en píxeles lógicos). */
function automaticInterfaceScale(width: number, height: number) {
  if (width <= 1440 || height <= 820) return 0.75; // HD 1280×720 / 1366×768, notebooks
  if (width <= 1920 || height <= 1100) return 0.85; // Full HD
  if (width <= 2560) return 1; // 2K, o 4K con escala de Windows 150 %
  return 1.1; // 4K al 100 %
}

/** Ctrl + / Ctrl − / Ctrl 0: cambia el tamaño de la interfaz y lo recuerda. */
function changeInterfaceScale(step: number | "reset") {
  const settings = database.getDisplaySettings();
  const win = controlWindow;
  const current = win && !win.isDestroyed() ? Math.round(win.webContents.getZoomFactor() * 100) : 100;
  const next = step === "reset" ? 0 : Math.max(60, Math.min(150, Math.round((current + step) / 5) * 5));
  database.saveDisplaySettings({ ...settings, uiScale: next });
  applyInterfaceScale();
  const applied = win && !win.isDestroyed() ? Math.round(win.webContents.getZoomFactor() * 100) : 100;
  return { scale: next, applied };
}

function applyInterfaceScale() {
  const win = controlWindow;
  if (!win || win.isDestroyed()) return;
  const chosen = Number(database.getDisplaySettings().uiScale) || 0;
  const { workAreaSize } = screen.getDisplayMatching(win.getBounds());
  const factor = chosen > 0
    ? Math.max(0.6, Math.min(1.5, chosen / 100))
    : automaticInterfaceScale(workAreaSize.width, workAreaSize.height);
  if (Math.abs(win.webContents.getZoomFactor() - factor) > 0.001) win.webContents.setZoomFactor(factor);
}

async function openProjection() {
  const settings = database.getDisplaySettings();
  if (projectionWindow && !projectionWindow.isDestroyed()) {
    await synchronizeProjectionWindows(settings);
    if (projectionWindow.isVisible()) projectionWindow.moveTop();
    return;
  }
  const { mainTarget } = projectionTargets(settings);
  projectionDisplayId = mainTarget?.id ?? null;
  const mainWindow = await createProjectionWindow(mainTarget, settings);
  projectionWindow = mainWindow;
  mainWindow.on("closed", () => {
    if (projectionWindow === mainWindow) projectionWindow = null;
    projectionDisplayId = null;
    if (thirdProjectionWindow && !thirdProjectionWindow.isDestroyed())
      thirdProjectionWindow.close();
    if (previewProjectionWindow && !previewProjectionWindow.isDestroyed())
      previewProjectionWindow.close();
    controlWindow?.webContents.send("projection:status-changed", false);
  });
  await synchronizeProjectionWindows(settings);
}

async function ensureLiveAudienceWindow() {
  if (liveAudienceWindow && !liveAudienceWindow.isDestroyed()) return;
  const settings = database.getDisplaySettings();
  const width = Math.max(320, Math.round(state.outputViewport.width));
  const height = Math.max(240, Math.round(state.outputViewport.height));
  const win = new BrowserWindow({
    show: false,
    width,
    height,
    frame: false,
    paintWhenInitiallyHidden: true,
    backgroundColor: settings.backgroundColor,
    webPreferences: {
      preload: join(app.getAppPath(), "electron/preload.cjs"),
      contextIsolation: true,
      nodeIntegration: false,
      backgroundThrottling: false,
    },
  });
  liveAudienceWindow = win;
  win.on("closed", () => {
    if (liveAudienceWindow === win) liveAudienceWindow = null;
  });
  await win.loadURL(rendererUrl("projection"));
  if (win.isDestroyed()) return;
  win.webContents.send("projection:display-settings", settings);
  win.webContents.send("projection:state", currentLiveState());
}

function closeLiveAudienceWindow() {
  if (liveAudienceWindow && !liveAudienceWindow.isDestroyed())
    liveAudienceWindow.destroy();
  liveAudienceWindow = null;
}

function previewAspectRatio(settings: DisplaySettings) {
  const fixed = fixedAspectRatio(settings.aspectRatio);
  if (fixed) return fixed;
  const viewport = projectionViewport(settings);
  return viewport.width / Math.max(1, viewport.height);
}

async function openFloatingPreview() {
  if (floatingPreviewWindow && !floatingPreviewWindow.isDestroyed()) {
    floatingPreviewWindow.show();
    floatingPreviewWindow.focus();
    return true;
  }
  const settings = database.getDisplaySettings();
  const ratio = previewAspectRatio(settings);
  const primary = screen.getPrimaryDisplay();
  const width = Math.min(760, Math.max(420, primary.workAreaSize.width - 80));
  const height = Math.round(width / ratio);
  const win = new BrowserWindow({
    width,
    height,
    minWidth: 360,
    minHeight: Math.round(360 / ratio),
    useContentSize: true,
    title: "Vista previa · FL Proyector",
    backgroundColor: settings.backgroundColor,
    resizable: true,
    movable: true,
    minimizable: true,
    maximizable: true,
    alwaysOnTop: true,
    autoHideMenuBar: true,
    webPreferences: {
      preload: join(app.getAppPath(), "electron/preload.cjs"),
      contextIsolation: true,
      nodeIntegration: false,
      backgroundThrottling: false,
    },
  });
  floatingPreviewWindow = win;
  win.setAspectRatio(ratio);
  win.setMenu(null);
  win.setMenuBarVisibility(false);
  win.on("closed", () => {
    if (floatingPreviewWindow === win) floatingPreviewWindow = null;
    controlWindow?.webContents.send("preview:window-status", false);
  });
  win.webContents.on("did-finish-load", () => {
    if (win.isDestroyed()) return;
    win.webContents.send("projection:display-settings", settings);
    win.webContents.send("projection:state", previewState ?? state);
  });
  await win.loadURL(rendererUrl("projection"));
  controlWindow?.webContents.send("preview:window-status", true);
  return true;
}

function closeFloatingPreview() {
  if (floatingPreviewWindow && !floatingPreviewWindow.isDestroyed())
    floatingPreviewWindow.close();
  floatingPreviewWindow = null;
}

async function createProjectionWindow(
  target: Electron.Display | undefined,
  settings: DisplaySettings,
  preview = false,
) {
  const resolution =
    settings.resolution === "display"
      ? null
      : settings.resolution.split("x").map(Number);
  const width = target?.bounds.width ?? resolution?.[0] ?? 960;
  const height = target?.bounds.height ?? resolution?.[1] ?? 540;
  const safeWidth = target ? Math.min(width, target.bounds.width) : width;
  const safeHeight = target ? Math.min(height, target.bounds.height) : height;
  const nativeFullscreen = Boolean(target);
  const windowsKiosk = process.platform === "win32" && nativeFullscreen;
  const win = new BrowserWindow({
    // A preset resolution creates an exact, borderless raster on the selected
    // display. Native mode stays fullscreen and uses the display's own size.
    x: target
      ? target.bounds.x + Math.round((target.bounds.width - safeWidth) / 2)
      : undefined,
    y: target
      ? target.bounds.y + Math.round((target.bounds.height - safeHeight) / 2)
      : undefined,
    width: safeWidth,
    height: safeHeight,
    frame: false,
    // Windows kiosk mode is more reliable than ordinary fullscreen when the
    // taskbar is configured to stay above borderless windows.
    fullscreen: process.platform !== "win32" && nativeFullscreen,
    kiosk: windowsKiosk,
    resizable: false,
    movable: false,
    minimizable: false,
    focusable: false,
    skipTaskbar: true,
    autoHideMenuBar: true,
    alwaysOnTop: false,
    backgroundColor: settings.backgroundColor,
    webPreferences: {
      preload: join(app.getAppPath(), "electron/preload.cjs"),
      contextIsolation: true,
      nodeIntegration: false,
      backgroundThrottling: false,
    },
  });
  win.setMenu(null);
  win.setMenuBarVisibility(false);
  win.setAutoHideMenuBar(true);
  let recovering = false;
  const sendProjectionState = () => {
    recovering = false;
    if (win.isDestroyed()) return;
    win.webContents.send("projection:display-settings", settings);
    win.webContents.send(
      "projection:state",
      preview ? (previewState ?? state) : currentLiveState(),
    );
  };
  const recoverProjectionRenderer = () => {
    if (recovering || win.isDestroyed()) return;
    recovering = true;
    setTimeout(() => {
      if (!win.isDestroyed()) win.webContents.reload();
    }, 180);
  };
  win.webContents.on("did-finish-load", sendProjectionState);
  win.on("unresponsive", recoverProjectionRenderer);
  win.webContents.on("render-process-gone", recoverProjectionRenderer);
  await win.loadURL(rendererUrl("projection"));
  if (windowsKiosk && target) {
    win.setBounds(target.bounds, false);
    win.setAlwaysOnTop(true, "screen-saver");
    win.setKiosk(true);
  }
  return win;
}

function applyDisplaySettingsToWindow(
  win: BrowserWindow,
  target: Electron.Display | undefined,
  settings: DisplaySettings,
) {
  const resolution =
    settings.resolution === "display"
      ? null
      : settings.resolution.split("x").map(Number);
  const host = target ?? screen.getPrimaryDisplay();
  win.setBackgroundColor(settings.backgroundColor);
  if (!target) {
    const requestedWidth = resolution?.[0] ?? 960;
    const requestedHeight = resolution?.[1] ?? 540;
    const width = Math.min(requestedWidth, host.bounds.width);
    const height = Math.min(requestedHeight, host.bounds.height);
    if (win.isKiosk()) win.setKiosk(false);
    if (win.isFullScreen()) win.setFullScreen(false);
    win.setAlwaysOnTop(false);
    win.setBounds({
      x: host.bounds.x + Math.round((host.bounds.width - width) / 2),
      y: host.bounds.y + Math.round((host.bounds.height - height) / 2),
      width,
      height,
    });
  } else if (process.platform === "win32") {
    // Kiosk plus screen-saver level guarantees that the secondary taskbar
    // cannot cover the bottom edge of the projection.
    win.setBounds(target.bounds, false);
    win.setAlwaysOnTop(true, "screen-saver");
    if (!win.isKiosk()) win.setKiosk(true);
  } else {
    win.setAlwaysOnTop(false);
    win.setBounds(target.bounds, false);
    if (!win.isFullScreen()) win.setFullScreen(true);
  }
  win.webContents.send("projection:display-settings", settings);
}

async function synchronizeProjectionWindows(settings: DisplaySettings) {
  if (!projectionWindow || projectionWindow.isDestroyed()) return;
  const { mainTarget, thirdTarget } = projectionTargets(settings);
  // A brief HDMI/display reset must never move the projection window onto the
  // operator's primary monitor. Hide it until Windows reports an external
  // display again, then restore it without taking keyboard focus.
  if (!mainTarget && projectionDisplayId !== null) {
    projectionWindow.hide();
    if (thirdProjectionWindow && !thirdProjectionWindow.isDestroyed())
      thirdProjectionWindow.hide();
    if (previewProjectionWindow && !previewProjectionWindow.isDestroyed())
      previewProjectionWindow.hide();
    return;
  }
  projectionDisplayId = mainTarget?.id ?? null;
  applyDisplaySettingsToWindow(projectionWindow, mainTarget, settings);
  if (!projectionWindow.isVisible()) projectionWindow.showInactive();

  if (!thirdTarget) {
    if (thirdProjectionWindow && !thirdProjectionWindow.isDestroyed())
      thirdProjectionWindow.close();
  } else if (!thirdProjectionWindow || thirdProjectionWindow.isDestroyed()) {
    const thirdWindow = await createProjectionWindow(thirdTarget, settings);
    thirdProjectionWindow = thirdWindow;
    thirdWindow.on("closed", () => {
      if (thirdProjectionWindow === thirdWindow) thirdProjectionWindow = null;
    });
  } else {
    applyDisplaySettingsToWindow(thirdProjectionWindow, thirdTarget, settings);
    if (!thirdProjectionWindow.isVisible()) thirdProjectionWindow.showInactive();
  }

  const previewTarget = projectionTargets(settings).previewTarget;
  if (!previewTarget) {
    if (previewProjectionWindow && !previewProjectionWindow.isDestroyed())
      previewProjectionWindow.close();
    return;
  }
  if (!previewProjectionWindow || previewProjectionWindow.isDestroyed()) {
    const previewWindow = await createProjectionWindow(previewTarget, settings, true);
    previewProjectionWindow = previewWindow;
    previewWindow.on("closed", () => {
      if (previewProjectionWindow === previewWindow) previewProjectionWindow = null;
    });
  } else {
    applyDisplaySettingsToWindow(previewProjectionWindow, previewTarget, settings);
    if (!previewProjectionWindow.isVisible()) previewProjectionWindow.showInactive();
  }
}

function refreshProjectionGeometry() {
  const settings = database.getDisplaySettings();
  mergeState({ outputViewport: projectionViewport(settings) });
  void synchronizeProjectionWindows(settings);
}

const imageExtensions = [
  ".png",
  ".jpg",
  ".jpeg",
  ".webp",
  ".gif",
  ".avif",
  ".bmp",
];
const videoExtensions = [
  ".mp4",
  ".webm",
  ".mov",
  ".mkv",
  ".m4v",
  ".avi",
  ".wmv",
  ".flv",
  ".mpeg",
  ".mpg",
  ".ts",
  ".mts",
  ".m2ts",
  ".ogv",
  ".3gp",
  ".vob",
  ".asf",
  ".divx",
  ".rm",
  ".rmvb",
  ".f4v",
  ".mxf",
  ".dv",
];
const validMedia = (name: string) =>
  [...imageExtensions, ...videoExtensions].includes(
    extname(name).toLowerCase(),
  );
const mediaUrl = (path: string) =>
  `fl-media://local/${encodeURIComponent(path)}`;

// Chromium can play ordinary MP4 and WebM files directly. Converting those
// files again made imports fail on some Windows machines when FFmpeg could not
// read a codec that Chromium itself could play. Keep conversion for legacy
// containers that need it, but preserve the files modern browsers understand.
const needsVideoConversion = (extension: string) =>
  videoExtensions.includes(extension) && ![".mp4", ".webm"].includes(extension);

// A GIF can contain an animation but the browser exposes it as an image, so
// its repeat count cannot be controlled from the meeting operator. Convert
// meeting GIFs to an ordinary MP4: that gives them the same reliable transport
// and explicit loop control as videos without changing the Fondos library.
const needsMeetingMediaConversion = (extension: string) =>
  needsVideoConversion(extension) || extension === ".gif";

const MEDIA_TYPES: Record<string, string> = {
  ".mp4": "video/mp4", ".m4v": "video/mp4", ".mov": "video/quicktime", ".webm": "video/webm",
  ".mkv": "video/x-matroska", ".ogv": "video/ogg", ".mp3": "audio/mpeg", ".m4a": "audio/mp4",
  ".wav": "audio/wav", ".ogg": "audio/ogg", ".jpg": "image/jpeg", ".jpeg": "image/jpeg",
  ".png": "image/png", ".gif": "image/gif", ".webp": "image/webp", ".svg": "image/svg+xml",
  ".bmp": "image/bmp", ".avif": "image/avif",
};

/**
 * Sirve los archivos de medios con soporte de rangos (206). Sin esto, los
 * videos cuyo índice está al final del archivo (muy común en los MP4 que
 * llegan por WhatsApp o salen del celular) no se podían reproducir ni
 * adelantar: el reproductor necesita pedir el final del archivo primero.
 */
async function serveMediaFile(request: Request) {
  try {
    const url = new URL(request.url);
    const path = decodeURIComponent(url.pathname.slice(1));
    const info = await stat(path);
    if (!info.isFile()) return new Response("No encontrado", { status: 404 });
    const size = info.size;
    const type = MEDIA_TYPES[extname(path).toLowerCase()] ?? "application/octet-stream";
    const range = /bytes=(\d*)-(\d*)/.exec(request.headers.get("range") ?? "");
    if (range && (range[1] || range[2])) {
      let start = range[1] ? Number(range[1]) : size - Number(range[2]);
      let end = range[1] && range[2] ? Number(range[2]) : size - 1;
      start = Math.max(0, start);
      end = Math.min(size - 1, end);
      if (start > end || start >= size)
        return new Response(null, { status: 416, headers: { "Content-Range": `bytes */${size}` } });
      const body = Readable.toWeb(createReadStream(path, { start, end })) as unknown as ReadableStream;
      return new Response(body, {
        status: 206,
        headers: {
          "Content-Type": type,
          "Content-Length": String(end - start + 1),
          "Content-Range": `bytes ${start}-${end}/${size}`,
          "Accept-Ranges": "bytes",
        },
      });
    }
    const body = Readable.toWeb(createReadStream(path)) as unknown as ReadableStream;
    return new Response(body, {
      status: 200,
      headers: { "Content-Type": type, "Content-Length": String(size), "Accept-Ranges": "bytes" },
    });
  } catch {
    return new Response("No encontrado", { status: 404 });
  }
}

/**
 * Lee los códecs de un archivo con FFmpeg ("ffmpeg -i" sin salida imprime la
 * información de las pistas). Devuelve null si no se pudo leer.
 */
async function probeVideoCodecs(source: string): Promise<{ video: string | null; audio: string | null } | null> {
  if (!ffmpegPath) return null;
  const executable = app.isPackaged ? ffmpegPath.replace("app.asar", "app.asar.unpacked") : ffmpegPath;
  return new Promise((resolve) => {
    let output = "";
    const child = spawn(executable, ["-hide_banner", "-i", source]);
    const timer = setTimeout(() => child.kill(), 15000);
    child.stderr?.on("data", (chunk) => (output += String(chunk)));
    child.once("error", () => {
      clearTimeout(timer);
      resolve(null);
    });
    child.once("close", () => {
      clearTimeout(timer);
      const video = /Stream #[^\n]*Video:\s*([a-z0-9_]+)/i.exec(output)?.[1]?.toLowerCase() ?? null;
      const audio = /Stream #[^\n]*Audio:\s*([a-z0-9_]+)/i.exec(output)?.[1]?.toLowerCase() ?? null;
      resolve(video || audio ? { video, audio } : null);
    });
  });
}

/**
 * Un MP4 o WebM puede traer códecs que Chromium no reproduce (H.265/HEVC de
 * celulares, ProRes, audio AC-3/DTS de películas): se veía negro o sin
 * sonido. En esos casos también se convierte.
 */
async function modernVideoNeedsConversion(source: string) {
  const codecs = await probeVideoCodecs(source);
  if (!codecs) return false;
  const playableVideo = ["h264", "vp8", "vp9", "av1"];
  const playableAudio = ["aac", "mp3", "opus", "vorbis", "flac"];
  return (
    (codecs.video !== null && !playableVideo.includes(codecs.video)) ||
    (codecs.audio !== null && !playableAudio.includes(codecs.audio))
  );
}

async function transcodeVideoToMp4(source: string, destination: string) {
  if (!ffmpegPath) {
    throw new Error("FFmpeg no está disponible para convertir este video.");
  }
  const executable = app.isPackaged
    ? ffmpegPath.replace("app.asar", "app.asar.unpacked")
    : ffmpegPath;
  try {
    await new Promise<void>((resolve, reject) => {
      const process = spawn(executable, [
        "-y",
        "-i",
        source,
        "-map",
        "0:v:0",
        "-map",
        "0:a?",
        "-c:v",
        "libx264",
        "-preset",
        "fast",
        "-crf",
        "20",
        // libx264 con yuv420p exige ancho y alto pares (algunos celulares no).
        "-vf",
        "scale=trunc(iw/2)*2:trunc(ih/2)*2",
        "-pix_fmt",
        "yuv420p",
        "-c:a",
        "aac",
        "-b:a",
        "192k",
        "-ac",
        "2",
        "-ar",
        "48000",
        "-movflags",
        "+faststart",
        destination,
      ]);
      process.once("error", reject);
      process.once("close", (code) =>
        code === 0
          ? resolve()
          : reject(new Error(`FFmpeg terminó con código ${code}`)),
      );
    });
  } catch (error) {
    await rm(destination, { force: true }).catch(() => undefined);
    throw error;
  }
}

const meetingMediaFromPayload = (payload: Record<string, unknown>) => {
  const embedded = payload.meetingMedia as MediaItem | undefined;
  if (embedded?.path && embedded.url) return embedded;
  return database
    .listMedia(mediaUrl)
    .find((item) => item.id === Number(payload.mediaId));
};

async function importMeetingMediaFile(source: string): Promise<MediaItem> {
  const extension = extname(source).toLowerCase();
  const required = needsMeetingMediaConversion(extension);
  const optional =
    !required && [".mp4", ".webm"].includes(extension) && (await modernVideoNeedsConversion(source));
  let convert = required || optional;
  let destination = join(
    meetingMediaDir,
    convert ? `${Date.now()}-${basename(source, extension)}.mp4` : `${Date.now()}-${basename(source)}`,
  );
  if (convert) {
    try {
      await transcodeVideoToMp4(source, destination);
    } catch (error) {
      if (!optional) throw error;
      // MP4/WebM: si la conversión falla, se usa el original como antes.
      console.warn("No se pudo convertir el video; se usa el original", error);
      convert = false;
      destination = join(meetingMediaDir, `${Date.now()}-${basename(source)}`);
      await copyFile(source, destination);
    }
  } else {
    await copyFile(source, destination);
  }
  return {
    // Meeting attachments intentionally don't belong to the global Fondos library.
    id: -Date.now(),
    name: basename(destination),
    path: destination,
    url: mediaUrl(destination),
    tags: [],
    favoriteSlot: null,
    kind: convert || !imageExtensions.includes(extension) ? "video" : "image",
  };
}

async function migrateMeetingVideosToMp4() {
  for (const meeting of database.listMeetings()) {
    for (const item of database.listMeetingItems(meeting.id)) {
      if (item.type !== "media") continue;
      const embedded = item.payload.meetingMedia as MediaItem | undefined;
      if (!embedded?.path) continue;
      const extension = extname(embedded.path).toLowerCase();
      if (
        !needsMeetingMediaConversion(extension) ||
        embedded.path.toLowerCase().endsWith("-compatible.mp4")
      )
        continue;

      const destination = join(
        meetingMediaDir,
        `${basename(embedded.path, extension)}-compatible.mp4`,
      );
      try {
        await transcodeVideoToMp4(embedded.path, destination);
        database.saveMeetingItem({
          ...item,
          payload: {
            ...item.payload,
            meetingMedia: {
              ...embedded,
              name: `${basename(embedded.name || embedded.path, extension)}.mp4`,
              path: destination,
              url: mediaUrl(destination),
              kind: "video",
            } satisfies MediaItem,
          },
        });
      } catch (error) {
        console.warn(
          `No se pudo convertir el video de la reunión: ${embedded.path}`,
          error,
        );
      }
    }
  }
}

function localNetworkAddresses() {
  const priority = (address: string) => {
    if (address.startsWith("192.168.")) return 0;
    if (address.startsWith("10.")) return 1;
    if (/^172\.(1[6-9]|2\d|3[01])\./.test(address)) return 2;
    return 3;
  };
  return Object.values(networkInterfaces())
    .flat()
    .filter(
      (item): item is NonNullable<typeof item> =>
        Boolean(item) && item!.family === "IPv4" && !item!.internal && !item!.address.startsWith("169.254."),
    )
    .map((item) => item.address)
    .sort((first, second) => priority(first) - priority(second));
}

function enableWindowsRemoteAccess() {
  if (process.platform !== "win32") return Promise.resolve(true);
  // Una sola ventana de permiso de Windows (antes eran dos) y sin reglas
  // duplicadas: se borran y se vuelven a crear. Mismas reglas que instala el
  // instalador (build/installer.nsh).
  const remoteIps = "localsubnet,10.0.0.0/8,172.16.0.0/12,192.168.0.0/16";
  const script = [
    'netsh advfirewall firewall delete rule name="FL Proyector - Control remoto"',
    'netsh advfirewall firewall delete rule name="FL Proyector - Descubrimiento local"',
    `netsh advfirewall firewall add rule name="FL Proyector - Control remoto" dir=in action=allow protocol=TCP localport=3001 remoteip=${remoteIps} profile=any enable=yes`,
    `netsh advfirewall firewall add rule name="FL Proyector - Descubrimiento local" dir=in action=allow protocol=UDP localport=5353 remoteip=${remoteIps} profile=any enable=yes`,
    // Si alguna vez se tocó "Cancelar" en el aviso del Firewall, Windows
    // creó una regla que BLOQUEA el programa, y un bloqueo gana sobre
    // cualquier permiso: el teléfono nunca encontraba la PC. Se borran las
    // reglas del programa y se permite explícitamente.
    `netsh advfirewall firewall delete rule name=all program="${process.execPath}"`,
    `netsh advfirewall firewall add rule name="FL Proyector - Programa" dir=in action=allow program="${process.execPath}" remoteip=${remoteIps} profile=any enable=yes`,
  ].join(" & ");
  return new Promise<boolean>((resolve) => {
    const command =
      `$p = Start-Process -FilePath 'cmd.exe' -ArgumentList @('/c', '${script.replace(/'/g, "''")}') -Verb RunAs -Wait -PassThru -WindowStyle Hidden; ` +
      "exit $p.ExitCode";
    const child = spawn(
      "powershell.exe",
      ["-NoProfile", "-NonInteractive", "-Command", command],
      { windowsHide: true },
    );
    child.once("error", () => resolve(false));
    child.once("exit", (code) => resolve(code === 0));
  });
}

function remoteMultimediaItems(
  meetingId: number,
): Array<{
  id: number;
  title: string;
  type: "media" | "presentation" | "announcement";
  kind: "image" | "video" | "presentation" | "announcement";
}> {
  const media = new Map(database.listMedia(mediaUrl).map((item) => [item.id, item]));
  const result: Array<{
    id: number;
    title: string;
    type: "media" | "presentation" | "announcement";
    kind: "image" | "video" | "presentation" | "announcement";
  }> = [];
  for (const item of database.listMeetingItems(meetingId)) {
    if (item.type === "announcement")
      result.push({ id: item.id, title: item.title, type: "announcement", kind: "announcement" });
    if (item.type === "presentation")
      result.push({ id: item.id, title: item.title, type: "presentation", kind: "presentation" });
    if (item.type === "media") {
      const source = meetingMediaFromPayload(item.payload as Record<string, unknown>);
      if (source)
        result.push({ id: item.id, title: item.title || source.name, type: "media", kind: source.kind });
    }
  }
  return result;
}

function beginRemoteMultimedia(itemId: number) {
  if (remoteActiveMediaItemId === null)
    remoteReturnState = {
      background: { ...state.background },
      video: { ...state.video },
    };
  remoteActiveMediaItemId = itemId;
}

function remoteBasePatch(): ProjectionPatch {
  if (!remoteReturnState) return {};
  const returnsToVideo = remoteReturnState.background.kind === "video";
  return {
    background: { ...remoteReturnState.background },
    video: {
      ...remoteReturnState.video,
      playing: returnsToVideo ? remoteReturnState.video.playing : false,
      loop: true,
      commandId: state.video.commandId + 1,
    },
  };
}

function clearRemoteMultimedia() {
  const restore = remoteBasePatch();
  remoteActiveMediaItemId = null;
  remoteReturnState = null;
  videoReturnBackground = null;
  mergeState({
    ...restore,
    blackout: false,
    logo: false,
    text: { visible: false },
    lowerThird: { visible: false },
    presentation: { visible: false },
  });
}

function finishVideoPlayback() {
  // A native `pause`/`ended` event can arrive a moment after the operator
  // pressed Stop. In that case the video was deliberately paused and must
  // remain selected so the remote Reproducir button can start it again.
  if (!state.video.playing || state.video.loop || !videoReturnBackground)
    return;
  if (remoteActiveMediaItemId !== null) {
    clearRemoteMultimedia();
    return;
  }
  const background = { ...videoReturnBackground };
  videoReturnBackground = null;
  mergeState({
    background,
    video: {
      playing: false,
      loop: true,
      seekTime: 0,
      currentTime: 0,
      commandId: state.video.commandId + 1,
    },
  });
}

function clearProjectionContent() {
  const remoteRestore = remoteReturnState;
  const restoredBackground = remoteRestore?.background ?? videoReturnBackground;
  const background = restoredBackground
    ? { ...restoredBackground }
    : { ...state.background };
  const backgroundIsVideo = background.kind === "video";
  const restoredVideo = remoteRestore?.video;
  const resumeLoopingBackground =
    backgroundIsVideo &&
    (restoredBackground ? restoredVideo?.playing !== false : state.video.loop);
  remoteActiveMediaItemId = null;
  remoteReturnState = null;
  videoReturnBackground = null;
  mergeState({
    background,
    blackout: false,
    logo: false,
    text: { visible: false, html: "" },
    lowerThird: { visible: false },
    presentation: { visible: false },
    alert: { visible: false },
    capture: { visible: false },
    video: {
      ...(restoredVideo ?? {}),
      playing: resumeLoopingBackground,
      loop: true,
      seekTime: resumeLoopingBackground
        ? Number(restoredVideo?.seekTime ?? state.video.seekTime ?? 0)
        : 0,
      currentTime: resumeLoopingBackground
        ? Number(restoredVideo?.currentTime ?? state.video.currentTime ?? 0)
        : 0,
      commandId: state.video.commandId + 1,
    },
  });
}

function projectRemoteMultimedia(itemId: number) {
  const item = database
    .listMeetings()
    .flatMap((meeting) => database.listMeetingItems(meeting.id))
    .find((value) => value.id === itemId);
  if (!item) return;
  beginRemoteMultimedia(itemId);
  const payload = item.payload as Record<string, unknown>;
  if (item.type === "presentation") {
    if (payload.nativeOnly && !(NativePowerPoint.supported() && database.getDisplaySettings().presentationEngine !== "builtin")) {
      void shell.openPath(String(payload.path || ""));
      return;
    }
    const slideCount = Number(payload.slideCount || (payload.previewSlides as unknown[] | undefined)?.length || 0);
    mergeState({
      ...remoteBasePatch(), blackout: false, logo: false, text: { visible: false }, lowerThird: { visible: false },
      presentation: { path: String(payload.path || ""), url: String(payload.url || ""), name: String(payload.name || item.title), previewSlides: payload.previewSlides as string[] | undefined, slideIndex: 0, slideCount, navigationId: state.presentation.navigationId, navigationDirection: 1, visible: true },
    });
    return;
  }
  if (item.type === "announcement") {
    mergeState({
      ...remoteBasePatch(), blackout: false, logo: false, presentation: { visible: false }, lowerThird: { visible: false },
      text: {
        html: String(payload.html || ""), kind: "anuncio", visible: true,
        position: (payload.position as ProjectionState["text"]["position"]) || "center",
        fontSize: Number(payload.fontSize || 64), fontFamily: String(payload.fontFamily || "Inter"),
        color: String(payload.color || "#ffffff"), backgroundColor: String(payload.backgroundColor || "rgba(0,0,0,0)"),
        align: (payload.align as ProjectionState["text"]["align"]) || "center",
        borderRadius: Number(payload.borderRadius || 0),
        template: (payload.template as ProjectionState["text"]["template"]) || "plain",
        animation:
          (payload.animation as ProjectionState["text"]["animation"]) || "fade",
        shadowEnabled: payload.shadowEnabled !== false,
        shadowColor: String(payload.shadowColor || "#000000"),
        shadowBlur: Number(payload.shadowBlur ?? 14),
      },
    });
    return;
  }
  if (item.type !== "media") return;
  const source = meetingMediaFromPayload(payload);
  if (!source) return;
  if (source.kind === "image") {
    mergeState({
      ...remoteBasePatch(), blackout: false, logo: false, text: { visible: false }, lowerThird: { visible: false },
      presentation: { path: null, url: source.url, name: source.name, previewSlides: [source.url], slideIndex: 0, slideCount: 1, navigationId: state.presentation.navigationId, navigationDirection: 1, visible: true },
    });
    return;
  }
  mergeState({
    blackout: false, logo: false, text: { visible: false }, lowerThird: { visible: false }, presentation: { visible: false },
    background: { id: source.id, url: source.url, name: source.name, kind: source.kind },
    video: source.kind === "video"
      ? {
          playing: true,
          // Respeta "Reproducir en bucle" del elemento: antes, desde el
          // teléfono, un video marcado en bucle se reproducía una sola vez.
          loop: payload.loop === true,
          seekTime: 0,
          currentTime: 0,
          duration: 0,
          commandId: state.video.commandId + 1,
        }
      : { playing: false, loop: true },
  });
}
const hydrateChurch = (settings: ChurchSettings): ChurchSettings => ({
  ...settings,
  logoUrl: settings.logoPath
    ? settings.logoUrl || mediaUrl(settings.logoPath)
    : null,
});

async function syncMedia() {
  const names = await readdir(mediaDir).catch(() => []);
  database.syncMedia(
    names.filter(validMedia).map((name) => join(mediaDir, name)),
  );
  controlWindow?.webContents.send("media:changed");
}

async function importMediaFile(source: string) {
  const extension = extname(source).toLowerCase();
  if (needsVideoConversion(extension)) {
    const destination = join(mediaDir, `${basename(source, extension)}-compatible.mp4`);
    await transcodeVideoToMp4(source, destination);
    return destination;
  }
  if ([".mp4", ".webm"].includes(extension) && (await modernVideoNeedsConversion(source))) {
    const destination = join(mediaDir, `${basename(source, extension)}-compatible.mp4`);
    try {
      await transcodeVideoToMp4(source, destination);
      return destination;
    } catch (error) {
      // Si la conversión falla, se importa el original como antes.
      console.warn("No se pudo convertir el video; se usa el original", error);
    }
  }
  const destination = join(mediaDir, basename(source));
  if (source !== destination) await copyFile(source, destination);
  return destination;
}

function restoreLastBackground() {
  const saved = database.getLastBackground();
  if (!saved?.id) return;
  const media = database.listMedia(mediaUrl).find((item) => item.id === saved.id);
  if (!media) {
    database.saveLastBackground(initialProjectionState.background);
    return;
  }
  state.background = {
    ...initialProjectionState.background,
    ...saved,
    id: media.id,
    url: media.url,
    name: media.name,
    kind: media.kind,
  };
  state.video = {
    ...state.video,
    playing: media.kind === "video",
    loop: true,
    seekTime: 0,
    currentTime: 0,
    duration: 0,
    commandId: state.video.commandId + 1,
  };
}

async function openverseRequest(endpoint: URL) {
  const requestHeaders = {
    Accept: "application/json",
    "Cache-Control": "no-cache",
    "User-Agent": "FL-Proyector/1.0 (Openverse background search)",
  };
  const readResponse = async (response: Response) => {
    const body = await response.text();
    if (Buffer.byteLength(body, "utf8") > 12 * 1024 * 1024)
      throw new Error("La respuesta de Openverse es demasiado grande.");
    return { status: response.status, body };
  };
  const requestWithElectron = async () => {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 15_000);
    try {
      const response = await net.fetch(endpoint.toString(), {
        method: "GET",
        headers: requestHeaders,
        signal: controller.signal,
      });
      return await readResponse(response);
    } catch (error) {
      if (error instanceof Error && error.name === "AbortError")
        throw new Error("Openverse tardó demasiado en responder.");
      throw error;
    } finally {
      clearTimeout(timeout);
    }
  };
  // Electron's network stack follows the system proxy and certificate store,
  // which is more reliable than a raw Node request on Windows installations.
  const response = await requestWithElectron();
  if (response.status === 429)
    throw new Error("Openverse recibió demasiadas búsquedas. Esperá un momento e intentá nuevamente.");
  if (response.status === 401 || response.status === 403)
    throw new Error("Openverse rechazó temporalmente la conexión. Volvé a intentar en unos segundos.");
  if (response.status < 200 || response.status >= 300)
    throw new Error(`Openverse no está disponible en este momento (código ${response.status}).`);
  try {
    return JSON.parse(response.body) as Record<string, unknown>;
  } catch {
    throw new Error("Openverse respondió con datos que no se pudieron interpretar.");
  }
}

async function searchOpenverse(
  query: string,
  orientation: "all" | "landscape" | "portrait" | "square",
  page: number,
): Promise<OpenverseSearchResponse> {
  const normalizedQuery = query.trim().replace(/\s+/g, " ");
  if (!normalizedQuery) return { items: [], page: 1, totalResults: 0, hasMore: false };
  const safePage = Math.max(1, Math.floor(page || 1));
  const cacheKey = `${orientation}:${safePage}:${normalizedQuery.toLocaleLowerCase("es-AR")}`;
  const cached = openverseSearchCache.get(cacheKey);
  if (cached && cached.expiresAt > Date.now()) return cached.value;
  const endpoint = new URL("https://api.openverse.org/v1/images/");
  endpoint.searchParams.set("q", normalizedQuery);
  endpoint.searchParams.set("page", String(safePage));
  // Openverse limits anonymous searches to 20 results per page.
  endpoint.searchParams.set("page_size", "20");
  endpoint.searchParams.set("mature", "false");
  endpoint.searchParams.set("size", "large");
  endpoint.searchParams.set("license", "cc0,pdm,by,by-sa");
  if (orientation !== "all") {
    endpoint.searchParams.set(
      "aspect_ratio",
      orientation === "landscape" ? "wide" : orientation === "portrait" ? "tall" : "square",
    );
  }
  const payload = (await openverseRequest(endpoint)) as {
    results?: Array<Record<string, unknown>>;
    page?: number;
    page_count?: number;
    result_count?: number;
  };
  const items = (payload.results ?? []).flatMap((record): OpenverseMediaResult[] => {
    const externalId = String(record.id || "").trim();
    const creator = String(record.creator || "Autor no informado").trim();
    const previewUrl = String(record.thumbnail || "").trim();
    const downloadUrl = String(record.url || "").trim();
    const width = Number(record.width || 0);
    const height = Number(record.height || 0);
    if (!externalId) return [];
    if (!previewUrl || !downloadUrl) return [];
    const item: OpenverseMediaResult = {
      provider: "Openverse",
      externalId,
      kind: "image",
      title: String(record.title || `${normalizedQuery} · ${creator}`).trim(),
      query: normalizedQuery,
      previewUrl,
      downloadUrl,
      sourceUrl: `https://openverse.org/image/${encodeURIComponent(externalId)}`,
      creator,
      creatorUrl: String(record.creator_url || "").trim(),
      width,
      height,
      license: [String(record.license || "").toUpperCase(), record.license_version]
        .filter(Boolean)
        .join(" "),
      licenseUrl: String(record.license_url || "").trim(),
      source: String(record.source || "Openverse").trim(),
    };
    openverseResultCache.set(externalId, {
      expiresAt: Date.now() + 2 * 60 * 60_000,
      value: item,
    });
    return [item];
  });
  const totalResults = Number(payload.result_count || items.length);
  const currentPage = Number(payload.page || safePage);
  const pageCount = Number(payload.page_count || currentPage);
  const value = {
    items,
    page: currentPage,
    totalResults,
    hasMore: currentPage < pageCount,
  };
  openverseSearchCache.set(cacheKey, { expiresAt: Date.now() + 10 * 60_000, value });
  return value;
}

const openversePreviewCache = new Map<string, { expiresAt: number; value: string }>();

async function loadOpenversePreview(url: string): Promise<string | null> {
  let remote: URL;
  try {
    remote = new URL(String(url));
  } catch {
    return null;
  }
  const hostname = remote.hostname.toLowerCase();
  const allowedHost =
    remote.protocol === "https:" &&
    (hostname === "openverse.org" || hostname.endsWith(".openverse.org") ||
      hostname === "upload.wikimedia.org" || hostname.endsWith(".wikimedia.org") ||
      hostname.endsWith(".staticflickr.com"));
  if (!allowedHost) return null;
  const cacheKey = remote.toString();
  const cached = openversePreviewCache.get(cacheKey);
  if (cached && cached.expiresAt > Date.now()) return cached.value;
  const response = await net.fetch(cacheKey, {
    method: "GET",
    headers: {
      Accept: "image/avif,image/webp,image/apng,image/svg+xml,image/*,*/*;q=0.8",
      Referer: "https://openverse.org/",
      "User-Agent": "FL-Proyector/1.0",
    },
  });
  if (!response.ok || !response.body) return null;
  const contentType = (response.headers.get("content-type") || "").split(";", 1)[0].toLowerCase();
  if (!contentType.startsWith("image/")) return null;
  const length = Number(response.headers.get("content-length") || 0);
  if (length > 8 * 1024 * 1024) return null;
  const bytes = Buffer.from(await response.arrayBuffer());
  if (bytes.length > 8 * 1024 * 1024) return null;
  const value = `data:${contentType};base64,${bytes.toString("base64")}`;
  openversePreviewCache.set(cacheKey, { expiresAt: Date.now() + 30 * 60_000, value });
  return value;
}

async function importOpenverseMedia(candidate: OpenverseMediaResult) {
  const cached = openverseResultCache.get(String(candidate.externalId || ""));
  if (!cached || cached.expiresAt <= Date.now())
    throw new Error("Este resultado venció. Realizá nuevamente la búsqueda antes de guardarlo.");
  const item = cached.value;
  const remoteUrl = new URL(item.downloadUrl);
  const hostname = remoteUrl.hostname.toLowerCase();
  if (
    remoteUrl.protocol !== "https:" ||
    hostname === "localhost" ||
    hostname.endsWith(".local") ||
    hostname === "127.0.0.1" ||
    hostname === "::1"
  ) throw new Error("Openverse devolvió una dirección de descarga no permitida.");
  const rawExtension = extname(remoteUrl.pathname).toLowerCase();
  const extension = imageExtensions.includes(rawExtension) ? rawExtension : ".jpg";
  const destination = join(mediaDir, `openverse-${item.externalId}${extension}`);
  const temporaryDestination = `${destination}.download`;
  const response = await net.fetch(remoteUrl.toString());
  if (!response.ok || !response.body)
    throw new Error("No se pudo descargar el fondo desde Openverse.");
  const contentType = response.headers.get("content-type") || "";
  const contentLength = Number(response.headers.get("content-length") || 0);
  if (!contentType.toLowerCase().startsWith("image/"))
    throw new Error("El resultado seleccionado no contiene una imagen válida.");
  if (contentLength > 100 * 1024 * 1024)
    throw new Error("La imagen supera el límite de descarga de 100 MB.");
  try {
    await pipeline(
      Readable.fromWeb(response.body as never),
      createWriteStream(temporaryDestination),
    );
    // Replace a previous copy only after the new download finished. This avoids
    // registering truncated images or videos when the network is interrupted.
    await rm(destination, { force: true });
    await rename(temporaryDestination, destination);
  } catch (error) {
    await rm(temporaryDestination, { force: true }).catch(() => undefined);
    throw error;
  }
  await syncMedia();
  const imported = database
    .listMedia(mediaUrl)
    .find((media) => media.path === destination);
  if (imported) {
    const name = String(item.title || `Openverse ${item.externalId}`).trim();
    const tags = [
      "Openverse",
      item.query,
      "imagen",
      item.width > item.height ? "horizontal" : item.height > item.width ? "vertical" : "cuadrado",
      item.creator,
      item.license,
      item.source,
    ].filter(Boolean);
    database.updateMediaDetails(imported.id, name, [...new Set(tags)]);
  }
  controlWindow?.webContents.send("media:changed");
  return database.listMedia(mediaUrl);
}

if (hasSingleInstanceLock)
  app.whenReady().then(async () => {
    // Keep only the native title bar controls (minimize, maximize and close).
    Menu.setApplicationMenu(null);
    mediaDir = join(app.getPath("documents"), "IglesiaPro", "Fondos");
    meetingMediaDir = join(app.getPath("documents"), "IglesiaPro", "Reuniones", "Medios");
    churchAssetsDir = join(app.getPath("userData"), "church-assets");
    await mkdir(mediaDir, { recursive: true });
    await mkdir(meetingMediaDir, { recursive: true });
    await mkdir(churchAssetsDir, { recursive: true });
    database = new AppDatabase(
      join(app.getPath("userData"), "fl-proyector.sqlite"),
    );
    // Openverse does not require credentials. Remove the obsolete Pexels key
    // left by versions 10.11.11–10.11.13.
    database.saveIntegrationSecret("pexels-api-key", "");
    database.removeBundledDemoMeeting();
    state.church = hydrateChurch(database.getChurchSettings());
    state.bibleStyle = database.getBibleDisplaySettings();
    bibleSplitOverrides = database.getBibleSplitOverrides();
    state.songStyle = database.getSongDisplaySettings();
    state.outputViewport = projectionViewport(database.getDisplaySettings());
    // Windows may report a new usable size after changing scaling, resolution,
    // orientation or reconnecting HDMI. Recalculate the safe canvas immediately.
    screen.on("display-added", refreshProjectionGeometry);
    screen.on("display-removed", refreshProjectionGeometry);
    screen.on("display-metrics-changed", refreshProjectionGeometry);
    screen.on("display-metrics-changed", () => applyInterfaceScale());
    const biblePath = join(app.getAppPath(), "assets", "bibles", "rv1909.json");
    const bibleData = JSON.parse(
      await readFile(biblePath, "utf8"),
    ) as BibleData;
    database.seedBible("RV1909", "Reina-Valera 1909", bibleData);
    const bundledXmlBibles = [
      ["DHH", "Biblia Dios Habla Hoy", "dhh.xml"],
      ["LBLA", "La Biblia de las Américas", "lbla.xml"],
      ["NTV", "Nueva Traducción Viviente", "ntv.xml"],
      ["NVI", "Nueva Versión Internacional", "nvi.xml"],
      ["RVR1960", "Reina-Valera 1960", "rvr1960.xml"],
      ["TLA", "Traducción en Lenguaje Actual", "tla.xml"],
      ["BLH", "Biblia Latinoamericana de Hoy", "blh.xml"],
    ] as const;
    for (const [code, name, file] of bundledXmlBibles) {
      if (database.hasBibleVersion(code)) continue;
      const xml = await readFile(
        join(app.getAppPath(), "assets", "bibles", "xml", file),
        "utf8",
      );
      database.seedBible(code, name, parseXmlBible(xml));
    }
    protocol.handle("fl-media", (request) => serveMediaFile(request));
    remoteServer = startRemoteServer(() => state, mergeState, {
      listVersions: () => database.listBibleVersions(true),
      listBooks: (versionId) => database.listBibleBooks(versionId),
      listVerses: (versionId, book, chapter) =>
        database.listBibleVerses(versionId, book, chapter),
    }, {
      listMeetings: () => database.listMeetings(),
      listItems: remoteMultimediaItems,
      project: projectRemoteMultimedia,
      clear: clearRemoteMultimedia,
      activeItemId: () => remoteActiveMediaItemId,
    }, {
      getCode: () => database.getCollaboratorCode(),
      listSongs: () => database.listSongs(""),
      saveSong: (song) => database.saveSong(song),
      songSaved: (id) => {
        if (
          state.text.kind !== "canto" ||
          state.text.sourceSongId !== id
        )
          return;
        const song = database.listSongs("").find((entry) => entry.id === id);
        if (!song) return;
        const stanzas = splitSongStanzas(song.content);
        const comparable = (html: string) =>
          html
            .replace(/<[^>]+>/g, " ")
            .replace(/&nbsp;/gi, " ")
            .replace(/\s+/g, " ")
            .trim()
            .toLocaleLowerCase("es-AR");
        const currentSection = comparable(state.text.html);
        const matchingIndex = stanzas.findIndex(
          (stanza) => comparable(stanza) === currentSection,
        );
        const storedIndex = Math.max(
          0,
          Math.min(
            Number(state.text.sourceSectionIndex || 0),
            Math.max(stanzas.length - 1, 0),
          ),
        );
        const index = matchingIndex >= 0 ? matchingIndex : storedIndex;
        mergeState({
          text: {
            html: stanzas[index] || song.content,
            title: state.songStyle.showTitle ? song.title : "",
            sourceSectionIndex: index,
            sourceSongStanzas: stanzas,
          },
        });
      },
      listMeetings: () => database.listMeetings(),
      createMeeting: (name, date) => database.createMeeting(name, date),
      updateMeeting: (id, patch) => database.updateMeeting(id, patch),
      deleteMeeting: (id) => database.deleteMeeting(id),
      listMeetingItems: (meetingId) => database.listMeetingItems(meetingId),
      saveMeetingItem: (item) => database.saveMeetingItem(item),
      deleteMeetingItem: (id) => database.deleteMeetingItem(id),
      reorderMeetingItems: (meetingId, ids) => database.reorderMeetingItems(meetingId, ids),
      notifyChanged: (scope) => {
        if (controlWindow && !controlWindow.isDestroyed())
          controlWindow.webContents.send("library:changed", scope);
      },
    }, {
      list: () => database.getSavedAlerts(),
    });
    await syncMedia();
    restoreLastBackground();
    chokidar
      .watch(mediaDir, { ignoreInitial: true })
      .on("all", () => syncMedia());

    registerAutoUpdaterEvents();
    ipcMain.handle("updates:get-status", () => updateStatus);
    ipcMain.handle("updates:release-history", () => getReleaseHistory());
    ipcMain.handle("updates:check", async () => {
      if (!app.isPackaged)
        return publishUpdateStatus({
          state: "development",
          currentVersion: app.getVersion(),
          availableVersion: null,
          progress: null,
          message:
            "La búsqueda está desactivada mientras se prueba el sistema.",
        });
      if (!(await configureAutoUpdater()))
        return publishUpdateStatus({
          state: "error",
          availableVersion: null,
          progress: null,
          message:
            "Todavía falta vincular el sistema con su repositorio de GitHub.",
        });
      publishUpdateStatus({
        state: "checking",
        availableVersion: null,
        progress: null,
        message: "Consultando las versiones publicadas…",
      });
      try {
        await autoUpdater.checkForUpdates();
      } catch (error) {
        publishUpdateStatus({
          state: "error",
          progress: null,
          message: `No se pudo comprobar: ${error instanceof Error ? error.message : String(error)}`,
        });
      }
      return updateStatus;
    });
    ipcMain.handle("updates:download", async () => {
      if (updateStatus.state !== "available") return updateStatus;
      publishUpdateStatus({
        state: "downloading",
        progress: 0,
        message: "Preparando la descarga…",
      });
      try {
        if (process.platform === "darwin") await downloadMacUpdate(String(updateStatus.availableVersion));
        else await autoUpdater.downloadUpdate();
      } catch (error) {
        publishUpdateStatus({
          state: "error",
          progress: null,
          message: `No se pudo descargar: ${error instanceof Error ? error.message : String(error)}`,
        });
      }
      return updateStatus;
    });
    ipcMain.handle("updates:install", async () => {
      if (updateStatus.state !== "downloaded") return false;
      if (process.platform === "darwin") {
        try {
          return await installMacUpdate();
        } catch (error) {
          publishUpdateStatus({
            state: "error",
            progress: null,
            message: `No se pudo instalar: ${error instanceof Error ? error.message : String(error)}`,
          });
          return false;
        }
      }
      setImmediate(() => autoUpdater.quitAndInstall(false, true));
      return true;
    });

    ipcMain.handle("projection:get-state", () => state);
    ipcMain.handle("projection:get-live-state", () => currentLiveState());
    ipcMain.handle("projection:freeze:get", () => projectionFrozen);
    ipcMain.handle("projection:freeze:set", (_event, frozen: boolean) =>
      setProjectionFrozen(Boolean(frozen)),
    );
    ipcMain.handle("preview:set-state", (_event, next: ProjectionState | null) => {
      previewState = next ? structuredClone(next) : null;
      if (previewProjectionWindow && !previewProjectionWindow.isDestroyed())
        previewProjectionWindow.webContents.send("projection:state", previewState ?? state);
      if (floatingPreviewWindow && !floatingPreviewWindow.isDestroyed())
        floatingPreviewWindow.webContents.send("projection:state", previewState ?? state);
    });
    ipcMain.handle("preview:clear", () => {
      previewState = null;
      if (previewProjectionWindow && !previewProjectionWindow.isDestroyed())
        previewProjectionWindow.webContents.send("projection:state", state);
      if (floatingPreviewWindow && !floatingPreviewWindow.isDestroyed())
        floatingPreviewWindow.webContents.send("projection:state", state);
    });
    ipcMain.handle("preview:window:get", () =>
      Boolean(floatingPreviewWindow && !floatingPreviewWindow.isDestroyed()),
    );
    ipcMain.handle("preview:window:set", async (_event, open: boolean) => {
      if (open) await openFloatingPreview();
      else closeFloatingPreview();
      return Boolean(floatingPreviewWindow && !floatingPreviewWindow.isDestroyed());
    });
    ipcMain.handle("projection:clear-content", clearProjectionContent);
    ipcMain.handle("capture:sources", () => listCaptureSources());
    installCaptureHandler();
    ipcMain.handle("app:open-external", async (_event, value: unknown) => {
      if (typeof value !== "string") return false;
      try {
        const url = new URL(value);
        const hostname = url.hostname.toLowerCase();
        const isAllowedHost =
          hostname === "wa.me" ||
          hostname === "openverse.org" ||
          hostname.endsWith(".openverse.org");
        if (url.protocol !== "https:" || !isAllowedHost) return false;
        await shell.openExternal(url.toString());
        return true;
      } catch {
        return false;
      }
    });
    ipcMain.handle(
      "projection:update-state",
      (_event, patch: ProjectionPatch) => mergeState(patch),
    );
    ipcMain.handle(
      "projection:set-persistent-background",
      (_event, patch: ProjectionPatch) => {
        mergeState(patch);
        database.saveLastBackground(state.background);
      },
    );
    ipcMain.handle("projection:video-ended", finishVideoPlayback);
    ipcMain.handle("projection:open", openProjection);
    ipcMain.handle("projection:close", () => {
      projectionWindow?.close();
      thirdProjectionWindow?.close();
      previewProjectionWindow?.close();
      previewState = null;
      setProjectionFrozen(false);
    });
    ipcMain.handle("projection:status", () => {
      const addresses = remoteServer?.isAvailable()
        ? localNetworkAddresses()
        : [];
      return {
        open: Boolean(projectionWindow),
        displays: screen.getAllDisplays().map((display) => ({
          id: display.id,
          label: display.label || `Pantalla ${display.id}`,
          width: Math.round(display.bounds.width * display.scaleFactor),
          height: Math.round(display.bounds.height * display.scaleFactor),
          cssWidth: display.bounds.width,
          cssHeight: display.bounds.height,
          scaleFactor: display.scaleFactor,
          primary: display.id === screen.getPrimaryDisplay().id,
        })),
        // The stable mDNS address is shown first so a new QR/web-app install
        // follows the projector across Wi-Fi networks without preserving a
        // DHCP IP from the previous church. Direct addresses remain fallback.
        remoteUrls: remoteServer?.isAvailable()
          ? [remoteLanUrl, ...addresses.map((address) => `http://${address}:3001`)]
          : [],
      };
    });
    ipcMain.handle("remote:enable-windows-access", enableWindowsRemoteAccess);
    ipcMain.handle("remote:full-control:get", () =>
      remoteServer.getFullControlStatus(),
    );
    ipcMain.handle("remote:full-control:set", (_event, enabled: boolean) =>
      remoteServer.setFullControlEnabled(Boolean(enabled)),
    );
    ipcMain.handle("settings:alerts:get", () => database.getSavedAlerts());
    ipcMain.handle("settings:alerts:set", (_event, alerts) =>
      database.saveSavedAlerts(Array.isArray(alerts) ? alerts : []),
    );
    ipcMain.handle("live-audience:status", () =>
      remoteServer.getLiveAudienceStatus(),
    );
    ipcMain.handle("live-audience:start", async () => {
      await ensureLiveAudienceWindow();
      const result = remoteServer.startLiveAudience(state);
      scheduleLiveAudienceFrame();
      return result;
    });
    ipcMain.handle("live-audience:stop", () => {
      if (liveAudienceCaptureTimer) clearTimeout(liveAudienceCaptureTimer);
      if (liveAudienceCaptureRetryTimer)
        clearTimeout(liveAudienceCaptureRetryTimer);
      liveAudienceCaptureTimer = null;
      liveAudienceCaptureRetryTimer = null;
      closeLiveAudienceWindow();
      return remoteServer.stopLiveAudience();
    });
    ipcMain.handle("media:list", () => database.listMedia(mediaUrl));
    ipcMain.handle("media:import", async (_event, paths: string[]) => {
      for (const source of paths.filter(validMedia))
        await importMediaFile(source);
      await syncMedia();
      return database.listMedia(mediaUrl);
    });
    ipcMain.handle("media:choose", async () => {
      const result = await dialog.showOpenDialog(controlWindow!, {
        properties: ["openFile", "multiSelections"],
        filters: [
          {
            name: "Imágenes y videos",
            extensions: [...imageExtensions, ...videoExtensions].map((value) =>
              value.slice(1),
            ),
          },
        ],
      });
      if (result.canceled) return database.listMedia(mediaUrl);
      for (const source of result.filePaths.filter(validMedia))
        await importMediaFile(source);
      await syncMedia();
      return database.listMedia(mediaUrl);
    });
    ipcMain.handle("media:choose-for-meeting", async () => {
      const result = await dialog.showOpenDialog(controlWindow!, {
        properties: ["openFile", "multiSelections"],
        filters: [
          {
            name: "Imágenes y videos",
            extensions: [...imageExtensions, ...videoExtensions].map((value) =>
              value.slice(1),
            ),
          },
        ],
      });
      if (result.canceled) return [];
      return Promise.all(
        result.filePaths.filter(validMedia).map(importMeetingMediaFile),
      );
    });
    ipcMain.handle(
      "openverse:search",
      (
        _event,
        query: string,
        orientation: "all" | "landscape" | "portrait" | "square",
        page = 1,
      ) => searchOpenverse(query, orientation, page),
    );
    ipcMain.handle("openverse:preview", (_event, url: string) =>
      loadOpenversePreview(url),
    );
    ipcMain.handle(
      "openverse:import",
      (_event, item: OpenverseMediaResult) => importOpenverseMedia(item),
    );
    ipcMain.handle(
      "media:favorite",
      (_event, id: number, slot: number | null) => {
        database.setFavorite(id, slot);
        controlWindow?.webContents.send("media:changed");
      },
    );
    ipcMain.handle(
      "media:edit-tags",
      async (event, _id: number, tags: string[]) => {
        if (!controlWindow) return null;
        if (tagsDialogWindow && !tagsDialogWindow.isDestroyed()) {
          tagsDialogWindow.focus();
          return null;
        }
        const escaped = JSON.stringify(tags.join(", ")).replace(
          /</g,
          "\\u003c",
        );
        const darkTheme = await event.sender
          .executeJavaScript("document.documentElement.dataset.theme === 'dark'", true)
          .catch(() => false);
        const dialogColors = darkTheme
          ? { bg: "#202020", surface: "#2b2b2b", input: "#252525", border: "#505050", text: "#ffffff", muted: "#c5c5c5", accent: "#60aee8", onAccent: "#071018" }
          : { bg: "#f3f3f3", surface: "#ffffff", input: "#fbfbfb", border: "#d2d2d2", text: "#1a1a1a", muted: "#616161", accent: "#0078d4", onAccent: "#ffffff" };
        const html = `<!doctype html><html><head><meta charset="UTF-8"><style>
      :root{font-family:"Segoe UI Variable Text","Segoe UI",sans-serif;color:${dialogColors.text};background:${dialogColors.bg}}*{box-sizing:border-box}body{margin:0;padding:20px 22px 16px;background:${dialogColors.surface};font-size:14px}label{display:block;margin-bottom:7px;color:${dialogColors.muted};font-size:12px}input{display:block;width:100%;height:32px;padding:0 10px;border:1px solid ${dialogColors.border};border-bottom-color:${dialogColors.muted};border-radius:4px;background:${dialogColors.input};color:${dialogColors.text};font-size:14px;outline:0}input:focus{border-color:${dialogColors.accent};box-shadow:0 0 0 1px ${dialogColors.accent}}.actions{display:flex;justify-content:flex-end;gap:8px;margin-top:18px}button{min-width:88px;height:32px;padding:0 14px;border:1px solid ${dialogColors.border};border-radius:4px;background:${dialogColors.surface};color:${dialogColors.text};font-weight:600;cursor:pointer}button.primary{border-color:${dialogColors.accent};background:${dialogColors.accent};color:${dialogColors.onAccent}}button:hover{filter:brightness(.96)}</style></head><body><form><label for="tags">Etiquetas separadas por coma</label><input id="tags" autofocus value=${escaped}><div class="actions"><button type="button" id="cancel">Cancelar</button><button class="primary" type="submit">Aceptar</button></div></form><script>const input=document.getElementById('tags');document.querySelector('form').onsubmit=event=>{event.preventDefault();window.flProyector.submitMediaTags(input.value)};document.getElementById('cancel').onclick=()=>window.flProyector.submitMediaTags(null);input.select();</script></body></html>`;
        return await new Promise<string[] | null>((resolve) => {
          const parent = controlWindow!;
          const win = new BrowserWindow({
            parent,
            modal: true,
            width: 430,
            height: 190,
            resizable: false,
            title: "Editar etiquetas",
            autoHideMenuBar: true,
            webPreferences: {
              preload: join(app.getAppPath(), "electron", "preload.cjs"),
              contextIsolation: true,
              nodeIntegration: false,
            },
          });
          win.setMenu(null);
          win.setMenuBarVisibility(false);
          win.setAutoHideMenuBar(true);
          tagsDialogWindow = win;
          let finished = false;
          const finish = (value: string[] | null) => {
            if (finished) return;
            finished = true;
            ipcMain.removeListener("media:tags-dialog-result", onResult);
            if (tagsDialogWindow === win) tagsDialogWindow = null;
            if (!win.isDestroyed()) win.close();
            resolve(value);
          };
          const onResult = (
            event: Electron.IpcMainEvent,
            value: string | null,
          ) => {
            if (event.sender !== win.webContents) return;
            finish(
              value === null
                ? null
                : value
                    .split(",")
                    .map((tag) => tag.trim())
                    .filter(Boolean),
            );
          };
          ipcMain.on("media:tags-dialog-result", onResult);
          win.on("closed", () => finish(null));
          win.loadURL(
            `data:text/html;charset=UTF-8,${encodeURIComponent(html)}`,
          );
        });
      },
    );
    ipcMain.handle("media:tags", (_event, id: number, tags: string[]) => {
      database.setTags(id, tags);
      controlWindow?.webContents.send("media:changed");
    });
    ipcMain.handle(
      "media:update-details",
      (_event, id: number, name: string, tags: string[]) => {
        const normalizedName = String(name || "").trim();
        if (!normalizedName) throw new Error("El nombre del fondo es obligatorio.");
        database.updateMediaDetails(id, normalizedName, tags);
        controlWindow?.webContents.send("media:changed");
      },
    );
    ipcMain.handle("media:delete", async (_event, id: number) => {
      const path = database.getMediaPath(id);
      if (!path) return false;
      try {
        await shell.trashItem(path);
      } catch {
        // Windows can reject shell.trashItem for files just downloaded by the
        // app. This exact file is inside the managed media directory, so it
        // is safe to remove it as a fallback.
        if (path.startsWith(mediaDir)) await rm(path, { force: true });
        else throw new Error("No se pudo enviar el fondo a la papelera.");
      }
      await syncMedia();
      controlWindow?.webContents.send("media:changed");
      return true;
    });
    ipcMain.handle(
      "songs:list",
      (_event, search: string, categoryId?: number | null) =>
        database.listSongs(search, categoryId),
    );
    ipcMain.handle("songs:categories", () => database.listCategories());
    ipcMain.handle("songs:save", (_event, song) => database.saveSong(song));
    ipcMain.handle("songs:delete", (_event, id: number) =>
      database.deleteSong(id),
    );
    ipcMain.handle("songs:create-category", (_event, name: string) =>
      database.createCategory(name),
    );
    ipcMain.handle(
      "lyrics:search",
      async (_event, title: string, artist: string): Promise<LyricsSearchResult[]> => {
        const normalizedTitle = String(title || "").trim();
        const normalizedArtist = String(artist || "").trim();
        if (!normalizedTitle) return [];
        const endpoint = new URL("https://lrclib.net/api/search");
        endpoint.searchParams.set("track_name", normalizedTitle);
        if (normalizedArtist)
          endpoint.searchParams.set("artist_name", normalizedArtist);
        const controller = new AbortController();
        const timeout = setTimeout(() => controller.abort(), 12_000);
        try {
          const response = await net.fetch(endpoint.toString(), {
            signal: controller.signal,
            headers: {
              "Lrclib-Client": `FL-Proyector v${app.getVersion()} (https://github.com/conexion354-source/Fl-Proyector)`,
            },
          });
          if (response.status === 429)
            throw new Error("El servidor recibió demasiadas búsquedas. Esperá unos segundos.");
          if (!response.ok)
            throw new Error("El servidor de letras no está disponible en este momento.");
          const records = (await response.json()) as Array<{
            id?: unknown;
            trackName?: unknown;
            name?: unknown;
            artistName?: unknown;
            albumName?: unknown;
            duration?: unknown;
            instrumental?: unknown;
            plainLyrics?: unknown;
          }>;
          if (!Array.isArray(records)) return [];
          return records
            .filter(
              (record) =>
                record.instrumental !== true &&
                typeof record.plainLyrics === "string" &&
                record.plainLyrics.trim(),
            )
            .slice(0, 20)
            .map((record) => ({
              provider: "LRCLIB" as const,
              externalId: Number(record.id || 0),
              title: String(record.trackName || record.name || normalizedTitle).trim(),
              artist: String(record.artistName || "Artista desconocido").trim(),
              album: (() => {
                const value = String(record.albumName || "").trim();
                return /^(null|undefined)$/i.test(value) ? "" : value;
              })(),
              duration: Math.max(0, Number(record.duration || 0)),
              lyrics: String(record.plainLyrics).replace(/\r\n?/g, "\n").trim(),
            }));
        } catch (error) {
          if (controller.signal.aborted)
            throw new Error("La búsqueda tardó demasiado. Revisá la conexión a Internet.");
          throw error;
        } finally {
          clearTimeout(timeout);
        }
      },
    );
    ipcMain.handle("bible:versions", () => database.listBibleVersions());
    ipcMain.handle("bible:version-enabled", (_event, id: number, enabled: boolean) =>
      database.setBibleVersionEnabled(id, enabled),
    );
    ipcMain.handle("bible:books", (_event, versionId: number) =>
      database.listBibleBooks(versionId),
    );
    ipcMain.handle(
      "bible:verses",
      (_event, versionId: number, book: string, chapter: number) =>
        database.listBibleVerses(versionId, book, chapter),
    );
    ipcMain.handle(
      "bible:search",
      (_event, versionId: number, search: string) =>
        database.searchBible(versionId, search),
    );
    ipcMain.handle("bible:import", async () => {
      const result = await dialog.showOpenDialog(controlWindow!, {
        properties: ["openFile"],
        filters: [{ name: "Biblia XML o JSON", extensions: ["xml", "json"] }],
      });
      if (result.canceled || !result.filePaths[0]) return false;
      const path = result.filePaths[0];
      const source = await readFile(path, "utf8");
      const data =
        extname(path).toLowerCase() === ".xml"
          ? parseXmlBible(source)
          : (JSON.parse(source) as BibleData);
      database.seedBible(
        basename(path, extname(path)).toUpperCase(),
        basename(path, extname(path)),
        data,
      );
      return true;
    });
    ipcMain.handle("settings:display:get", () => database.getDisplaySettings());
    ipcMain.handle("ui:scale", (_event, step: number | "reset") => changeInterfaceScale(step));
    ipcMain.handle("ui:scale:get", () => ({
      scale: Number(database.getDisplaySettings().uiScale) || 0,
      applied: controlWindow && !controlWindow.isDestroyed() ? Math.round(controlWindow.webContents.getZoomFactor() * 100) : 100,
    }));
    ipcMain.handle(
      "settings:display:set",
      async (_event, settings: DisplaySettings) => {
        database.saveDisplaySettings(settings);
        applyInterfaceScale();
        mergeState({ outputViewport: projectionViewport(settings) });
        await synchronizeProjectionWindows(settings);
        if (settings.previewEnabled && settings.previewDisplayId === null)
          await openFloatingPreview();
        else if (settings.previewDisplayId !== null)
          closeFloatingPreview();
        if (floatingPreviewWindow && !floatingPreviewWindow.isDestroyed()) {
          const ratio = previewAspectRatio(settings);
          floatingPreviewWindow.setAspectRatio(ratio);
          floatingPreviewWindow.webContents.send("projection:display-settings", settings);
        }
        // The operator preview uses the same display setting as the actual
        // projector. Notify it too, not only the projection windows.
        controlWindow?.webContents.send("projection:display-settings", settings);
      },
    );
    ipcMain.handle("settings:church:get", () =>
      hydrateChurch(database.getChurchSettings()),
    );
    ipcMain.handle(
      "settings:church:set",
      (_event, settings: ChurchSettings) => {
        const hydrated = hydrateChurch(settings);
        database.saveChurchSettings(hydrated);
        mergeState({ church: hydrated });
      },
    );
    ipcMain.handle("settings:church:pick-logo", async () => {
      const result = await dialog.showOpenDialog(controlWindow!, {
        properties: ["openFile"],
        filters: [
          {
            name: "Logo o imagen de la iglesia",
            extensions: ["png", "jpg", "jpeg"],
          },
        ],
      });
      if (result.canceled || !result.filePaths[0]) return null;
      const source = result.filePaths[0],
        extension = extname(source).toLowerCase(),
        destination = join(churchAssetsDir, `logo${extension}`);
      if (source !== destination) await copyFile(source, destination);
      return {
        path: destination,
        url: `${mediaUrl(destination)}?v=${Date.now()}`,
      };
    });
    ipcMain.handle("settings:bible:get", () =>
      database.getBibleDisplaySettings(),
    );
    ipcMain.handle(
      "settings:bible:set",
      (_event, settings: BibleDisplaySettings) => {
        database.saveBibleDisplaySettings(settings);
        mergeState({ bibleStyle: settings });
      },
    );
    ipcMain.handle("settings:bible-splits:get", () => bibleSplitOverrides);
    ipcMain.handle(
      "settings:bible-splits:set",
      (_event, raw: unknown) => {
        const entries = Object.entries(
          raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {},
        )
          .filter(
            ([key, value]) =>
              key.length <= 320 &&
              typeof value === "number" &&
              Number.isInteger(value) &&
              value > 0,
          )
          .slice(0, 1200) as [string, number][];
        bibleSplitOverrides = Object.fromEntries(entries);
        database.saveBibleSplitOverrides(bibleSplitOverrides);
      },
    );
    ipcMain.handle("settings:songs:get", () =>
      database.getSongDisplaySettings(),
    );
    ipcMain.handle(
      "settings:songs:set",
      (_event, settings: SongDisplaySettings) => {
        database.saveSongDisplaySettings(settings);
        mergeState({ songStyle: settings });
      },
    );
    ipcMain.handle("settings:collaborator:get", () => database.getCollaboratorCode());
    ipcMain.handle("settings:collaborator:set", (_event, code: string) =>
      database.saveCollaboratorCode(code),
    );
    ipcMain.handle("meetings:list", () => database.listMeetings());
    ipcMain.handle(
      "meetings:create",
      (_event, name: string, date?: string | null) =>
        database.createMeeting(name, date),
    );
    ipcMain.handle("meetings:delete", (_event, id: number) =>
      database.deleteMeeting(id),
    );
    ipcMain.handle(
      "meetings:update",
      (_event, id: number, patch: { name?: string; color?: string }) =>
        database.updateMeeting(id, patch),
    );
    ipcMain.handle("meeting-items:list", (_event, meetingId: number) =>
      database.listMeetingItems(meetingId),
    );
    ipcMain.handle("meeting-items:save", (_event, item) =>
      database.saveMeetingItem(item),
    );
    ipcMain.handle("meeting-items:delete", (_event, id: number) =>
      database.deleteMeetingItem(id),
    );
    ipcMain.handle(
      "meeting-items:reorder",
      (_event, meetingId: number, ids: number[]) =>
        database.reorderMeetingItems(meetingId, ids),
    );
    ipcMain.handle("presentation:import", async () => {
      const result = await dialog.showOpenDialog(controlWindow!, {
        properties: ["openFile"],
        filters: [
          {
            name: "PowerPoint (todos los formatos)",
            extensions: ["ppt", "pps", "pot", "pptx", "ppsx", "pptm", "ppsm", "potx", "potm"],
          },
        ],
      });
      if (result.canceled || !result.filePaths[0]) return null;
      const directory = join(
        app.getPath("documents"),
        "IglesiaPro",
        "Presentaciones",
      );
      await mkdir(directory, { recursive: true });
      const source = result.filePaths[0],
        destination = join(directory, basename(source));
      if (source !== destination) await copyFile(source, destination);
      return {
        path: destination,
        url: mediaUrl(destination),
        name: basename(destination),
        nativeOnly: [".ppt", ".pps", ".pot"].includes(extname(destination).toLowerCase()),
      };
    });
    ipcMain.handle("presentation:read", async (_event, path: string) => {
      const source = String(path || "").trim();
      const extension = extname(source).toLowerCase();
      if (!source || ![".pptx", ".ppsx", ".pptm", ".ppsm", ".potx", ".potm"].includes(extension))
        throw new Error("El archivo no es una presentación compatible.");
      const content = await readFile(source);
      // All supported Office Open XML formats are ZIP containers. Rejecting
      // an invalid/empty file here produces a useful error before the React
      // viewer tries to parse it in every projection window.
      if (
        content.length < 4 ||
        content[0] !== 0x50 ||
        content[1] !== 0x4b
      )
        throw new Error("El archivo de PowerPoint está vacío o dañado.");
      return content;
    });
    ipcMain.handle("presentation:open", (_event, path: string) =>
      shell.openPath(path),
    );
    await createControlWindow();
    const savedDisplaySettings = database.getDisplaySettings();
    if (savedDisplaySettings.previewEnabled && savedDisplaySettings.previewDisplayId === null)
      await openFloatingPreview();
    // Existing MPG/AVI/MOV attachments are upgraded in the background so a
    // large meeting cannot delay the opening of the control window.
    void migrateMeetingVideosToMp4()
      .then(() => {
        if (controlWindow && !controlWindow.isDestroyed())
          controlWindow.webContents.send("library:changed", "meetings");
      })
      .catch((error) =>
        console.warn("No se pudieron revisar los videos de las reuniones.", error),
      );
    app.on("activate", () => {
      if (BrowserWindow.getAllWindows().length === 0) createControlWindow();
    });
  });

app.on("second-instance", () => {
  if (!controlWindow) return;
  if (controlWindow.isMinimized()) controlWindow.restore();
  controlWindow.show();
  controlWindow.focus();
});

app.on("window-all-closed", () => {
  if (process.platform !== "darwin") app.quit();
});
app.on("before-quit", () => {
  stopNativePowerPoint();
  remoteServer?.close();
});
