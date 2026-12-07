import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'
import aiHandler from './api/ai.js'
import healthHandler from './api/health.js'
import rappelHandler from './api/rappel.js'
import pushHandler from './api/push.js'
import subHandler from './api/push-subscribe.js'

// En production, Vercel sert les fichiers de api/ tout seul. En développement,
// `vite` ne connaît pas les fonctions serverless : ce petit plugin monte les
// MÊMES fichiers sur les mêmes routes, pour qu'on ne teste jamais un chemin
// différent de celui qui tournera en ligne.
const ROUTES = {
  '/api/ai': aiHandler,
  '/api/health': healthHandler,
  '/api/rappel': rappelHandler,
  '/api/push-subscribe': subHandler,
  '/api/push': pushHandler,
}

const devApi = {
  name: 'dev-api',
  configureServer(server) {
    for (const [route, handler] of Object.entries(ROUTES)) {
      server.middlewares.use(route, async (req, res) => {
        const chunks = []
        for await (const c of req) chunks.push(c)
        req.body = chunks.length ? Buffer.concat(chunks).toString('utf8') : ''

        res.status = (code) => { res.statusCode = code; return res }
        res.json = (o) => { res.setHeader('Content-Type', 'application/json'); res.end(JSON.stringify(o)); return res }
        res.send = (t) => { res.end(t); return res }

        try { await handler(req, res) }
        catch (e) {
          res.statusCode = 500
          res.end(JSON.stringify({ error: String(e?.message || e) }))
        }
      })
    }
  },
}

export default defineConfig({
  plugins: [react(), devApi],
})
