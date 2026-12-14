import { describe, expect, it, vi } from 'vitest'
import { onEnsureFilesPanel, onOpenFileRequest, requestOpenFile } from './open-file-bus'

describe('open-file bus', () => {
  it('delivers the line with the path to a mounted viewer', () => {
    const viewer = vi.fn()
    const panel = vi.fn()
    const offPanel = onEnsureFilesPanel('a1', panel)
    const off = onOpenFileRequest('a1', viewer)
    requestOpenFile('a1', '/r/src/x.ts', 42)
    expect(panel).toHaveBeenCalledTimes(1)
    expect(viewer).toHaveBeenCalledWith('/r/src/x.ts', 42)
    off(); offPanel()
  })

  it('parks a request (and its line) until the viewer mounts', () => {
    requestOpenFile('a2', '/r/b.rs', 7)
    const viewer = vi.fn()
    const off = onOpenFileRequest('a2', viewer)
    expect(viewer).toHaveBeenCalledWith('/r/b.rs', 7)
    off()
  })
})
