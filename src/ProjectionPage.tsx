import { useEffect, useState, type CSSProperties } from 'react'
import { initialDisplaySettings, type DisplaySettings } from '../shared/types'
import { ProjectionStage } from './components/ProjectionStage'
import { useProjectionState } from './hooks/useProjectionState'

function useWindowSize() {
  const [size, setSize] = useState(() => ({ width: window.innerWidth, height: window.innerHeight }))
  useEffect(() => {
    const update = () => setSize({ width: window.innerWidth, height: window.innerHeight })
    window.addEventListener('resize', update)
    return () => window.removeEventListener('resize', update)
  }, [])
  return size
}

/**
 * Posición exacta de la salida dentro de la ventana, o null para el modo
 * original (centrada y ajustada). Si la ventana es más chica que el recuadro
 * pedido (por ejemplo, la vista previa flotante), vuelve al modo ajustado para
 * no recortar la imagen.
 */
function exactPlacement(
  settings: DisplaySettings,
  viewport: { width: number; height: number },
  windowSize: { width: number; height: number },
) {
  const placement = settings.outputPlacement ?? 'fit'
  if (placement === 'fit') return null
  const x = placement === 'offset' ? Math.max(0, Math.round(Number(settings.outputOffsetX) || 0)) : 0
  const y = placement === 'offset' ? Math.max(0, Math.round(Number(settings.outputOffsetY) || 0)) : 0
  if (x + viewport.width > windowSize.width + 1 || y + viewport.height > windowSize.height + 1) return null
  return { x, y }
}

export function ProjectionPage() {
  const { state } = useProjectionState()
  const [displaySettings, setDisplaySettings] = useState(initialDisplaySettings)
  const windowSize = useWindowSize()
  useEffect(() => {
    window.flProyector.getDisplaySettings().then(setDisplaySettings)
    return window.flProyector.onDisplaySettings(setDisplaySettings)
  }, [])
  const viewport = state.outputViewport
  const exact = exactPlacement(displaySettings, viewport, windowSize)
  return (
    <main
      className={`projection-page${exact ? ' projection-page-exact' : ''}`}
      style={{ backgroundColor: displaySettings.backgroundColor }}
    >
      <div
        className="projection-viewport"
        style={{
          "--projection-width": viewport.width,
          "--projection-height": viewport.height,
          ...(exact
            ? { left: exact.x, top: exact.y, width: viewport.width, height: viewport.height }
            : {}),
        } as CSSProperties}
      >
        <ProjectionStage
          state={state}
          onVideoEnded={() => window.flProyector.finishVideoPlayback()}
        />
      </div>
    </main>
  )
}
