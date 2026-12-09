import { describe, it, expect, vi } from 'vitest'
import { render, screen, fireEvent } from '@testing-library/react'
import { PanelOverlay } from '../components/reader/PanelOverlay.js'

describe('PanelOverlay', () => {
  it('is exposed as a modal dialog named by its title', () => {
    render(<PanelOverlay title="目錄" onClose={vi.fn()}><button type="button">第1章</button></PanelOverlay>)
    const dialog = screen.getByRole('dialog', { name: '目錄' })
    expect(dialog.getAttribute('aria-modal')).toBe('true')
  })

  it('closes on Escape', () => {
    const onClose = vi.fn()
    render(<PanelOverlay title="目錄" onClose={onClose}><button type="button">第1章</button></PanelOverlay>)
    expect(onClose).not.toHaveBeenCalled()
    fireEvent.keyDown(document, { key: 'Escape' })
    expect(onClose).toHaveBeenCalledTimes(1)
  })

  it('moves initial focus to the first focusable control that is not the close button', () => {
    render(
      <PanelOverlay title="目錄" onClose={vi.fn()}>
        <button type="button">第1章</button>
        <button type="button">第2章</button>
      </PanelOverlay>,
    )
    expect(document.activeElement).toBe(screen.getByRole('button', { name: '第1章' }))
    expect(document.activeElement).not.toBe(screen.getByRole('button', { name: '關閉' }))
  })

  it('returns focus to the previously focused element when it unmounts', () => {
    render(<button type="button">開啟目錄</button>)
    const opener = screen.getByRole('button', { name: '開啟目錄' })
    opener.focus()
    const panel = render(<PanelOverlay title="目錄" onClose={vi.fn()}><button type="button">第1章</button></PanelOverlay>)
    expect(document.activeElement).toBe(screen.getByRole('button', { name: '第1章' }))
    panel.unmount()
    expect(document.activeElement).toBe(opener)
  })
})
