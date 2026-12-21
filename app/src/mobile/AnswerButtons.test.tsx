// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, waitFor } from '@testing-library/react'
import { AnswerButtons } from './SessionControls'

afterEach(cleanup)

describe('one-tap answers', () => {
  it('sends once, holds every button until the question changes, then frees them', async () => {
    const approve = vi.fn(async () => {})
    const deny = vi.fn(async () => {})
    const answers = [
      { label: 'Approve', className: 'btn primary', send: approve },
      { label: 'Deny', className: 'btn ghost', send: deny },
    ]
    const view = render(<AnswerButtons answerKey="s1:proceed?" answers={answers} className="btnrow" />)
    fireEvent.click(view.getByText('Approve'))
    fireEvent.click(view.getByText('Sending…'))
    fireEvent.click(view.getByText('Deny'))
    await waitFor(() => expect(view.getByText('Sent ✓')).toBeTruthy())
    expect(approve).toHaveBeenCalledTimes(1)
    expect(deny).not.toHaveBeenCalled()
    expect((view.getByText('Deny') as HTMLButtonElement).disabled).toBe(true)
    // the agent shows its next question: the buttons answer that one
    view.rerender(<AnswerButtons answerKey="s1:next?" answers={answers} className="btnrow" />)
    expect((view.getByText('Approve') as HTMLButtonElement).disabled).toBe(false)
  })

  it('shows a failed send and allows a retry', async () => {
    const send = vi.fn().mockRejectedValueOnce(new Error('offline')).mockResolvedValueOnce(undefined)
    const view = render(<AnswerButtons answerKey="k" answers={[{ label: 'Approve', className: 'btn', send }]} className="btnrow" />)
    fireEvent.click(view.getByText('Approve'))
    await waitFor(() => expect(view.getByText('offline')).toBeTruthy())
    fireEvent.click(view.getByText('Approve'))
    await waitFor(() => expect(view.getByText('Sent ✓')).toBeTruthy())
    expect(send).toHaveBeenCalledTimes(2)
  })
})
