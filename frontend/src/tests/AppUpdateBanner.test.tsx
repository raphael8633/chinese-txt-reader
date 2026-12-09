import { describe, it, expect, vi, beforeEach } from 'vitest'
import { render, screen, fireEvent } from '@testing-library/react'
import { AppUpdateControl } from '../AppUpdateBanner.js'
import * as appUpdate from '../appUpdate.js'

vi.mock('../appUpdate.js', () => ({
  activateAppUpdate: vi.fn().mockResolvedValue(undefined),
  checkForAppUpdate: vi.fn().mockResolvedValue(undefined),
  subscribeAppUpdate: vi.fn(),
}))

describe('AppUpdateControl', () => {
  beforeEach(() => {
    vi.resetAllMocks()
  })

  it('renders an embeddable update control for reader toolbar', () => {
    vi.mocked(appUpdate.subscribeAppUpdate).mockImplementation(listener => {
      listener('idle')
      return vi.fn()
    })

    render(<AppUpdateControl />)
    fireEvent.click(screen.getByText('檢查更新'))

    expect(appUpdate.checkForAppUpdate).toHaveBeenCalled()
  })

  it('activates an available app update', () => {
    vi.mocked(appUpdate.subscribeAppUpdate).mockImplementation(listener => {
      listener('available')
      return vi.fn()
    })

    render(<AppUpdateControl />)
    fireEvent.click(screen.getByText('更新'))

    expect(appUpdate.activateAppUpdate).toHaveBeenCalled()
    expect(appUpdate.checkForAppUpdate).not.toHaveBeenCalled()
  })
})
