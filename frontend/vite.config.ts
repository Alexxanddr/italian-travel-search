import { defineConfig, loadEnv, type ViteDevServer, type PreviewServer } from 'vite';
import { browserRoutes } from '../src/browser-routes.ts';

function guardBrowserApi(server: ViteDevServer | PreviewServer) {
  server.middlewares.use((request, response, next) => {
    const path = request.url?.split('?')[0] ?? '';
    if (!path.startsWith('/api/')) return next();
    if (request.method !== 'GET') return response.writeHead(405, { Allow: 'GET' }).end();
    if (!browserRoutes.has(path.slice(4))) return response.writeHead(404).end();
    next();
  });
}

export default defineConfig(({ mode }) => {
  const env = loadEnv(mode, process.cwd(), 'API_');
  const target = env.API_ORIGIN || 'http://127.0.0.1:3000';
  const url = new URL(target);
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.pathname !== '/' || url.search || url.hash) throw new Error('API_ORIGIN must be an HTTP(S) origin without credentials or path');
  const aliases = '^/api(?:' + [...browserRoutes].join('|') + ')(?:\\?|$)';
  const proxy = { [aliases]: { target: url.origin, changeOrigin: true, rewrite: (path: string) => path.replace(/^\/api(?=\/)/, '') } };
  return {
    plugins: [{ name: 'browser-api', configureServer: guardBrowserApi, configurePreviewServer: guardBrowserApi }],
    server: { proxy }, preview: { proxy },
  };
});
