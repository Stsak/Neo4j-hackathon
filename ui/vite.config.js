import { defineConfig, loadEnv } from 'vite'
import react from '@vitejs/plugin-react'

// The proxy adds the Relate credential server-side, so it never reaches the browser bundle.
export default defineConfig(({ mode }) => {
  const auth = loadEnv(mode, '.', '').RELATE_AUTH
  if (!auth) throw new Error('Set RELATE_AUTH=user:password before starting Vite')

  return {
    plugins: [react()],
    server: {
      proxy: {
        '/relate': {
          target: 'http://127.0.0.1:7474',
          rewrite: (path) => path.replace(/^\/relate/, ''),
          headers: { Authorization: 'Basic ' + Buffer.from(auth).toString('base64') },
        },
        // In-process OTel FastAPI on the worker (workflow.py run) — no external collector.
        '/otel': {
          target: 'http://127.0.0.1:4318',
          rewrite: (path) => path.replace(/^\/otel/, ''),
        },
      },
    },
  }
})
