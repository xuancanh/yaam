import { describe, expect, it } from 'vitest'
import { detectServers } from './dev-servers'

describe('dev servers', () => {
  it('reads loopback URLs from tool output and replies, newest first', () => {
    expect(detectServers([
      { id: '1', kind: 'tool', text: 'npm run dev', detail: '  VITE ready\n  ➜  Local:   http://localhost:5173/\n  ➜  Network: http://192.168.1.4:5173/' },
      { id: '2', kind: 'assistant', text: 'The API runs at http://127.0.0.1:8080/health and the docs at https://example.com.' },
      { id: '3', kind: 'user', text: 'see http://localhost:9999' },
      { id: '4', kind: 'tool', text: 'x', detail: 'listening on http://0.0.0.0:5173 and http://localhost:80' },
    ])).toEqual(['http://localhost:5173', 'http://localhost:8080'])
  })
})
