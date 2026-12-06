import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'
import aiHandler from './api/ai.js'

// En production, Vercel sert api/ai.js tout seul. En développement, `vite` ne
// connaît pas les fonctions serverless : ce petit plugin monte le MÊME fichier
// sur la même route, pour qu'on ne teste jamais un chemin différent de celui
// qui tournera en ligne.
const devApi = {
  name: 'dev-api',
  configureServer(server) {
    server.middlewares.use('/api/ai', async (req, res) => {
      const chunks = []
      for await (const c of req) chunks.push(c)
      req.body = chunks.length ? Buffer.concat(chunks).toString('utf8') : ''

      res.status = (code) => { res.statusCode = code; return res }
      res.json = (o) => { res.setHeader('Content-Type', 'application/json'); res.end(JSON.stringify(o)); return res }
      res.send = (t) => { res.end(t); return res }

      try { await aiHandler(req, res) }
      catch (e) {
        res.statusCode = 500
        res.end(JSON.stringify({ error: String(e?.message || e) }))
      }
    })
  },
}

export default defineConfig({
  plugins: [react(), devApi],
})
