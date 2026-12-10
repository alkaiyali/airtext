import { defineConfig } from 'vitest/config'
import react from '@vitejs/plugin-react'

export default defineConfig({
  plugins: [react()],
  build: {
    target: 'es2022',
  },
  test: {
    // The ECDH handshake tests poll real timers and take milliseconds
    // locally, but Vitest's 5s default flakes on loaded CI runners. The
    // helpers' own wait deadlines stay below this ceiling.
    testTimeout: 20_000,
  },
})
