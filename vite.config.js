import { defineConfig } from 'vite';

// Inyecta el módulo online en el HTML existente para conservar intacto el juego local.
export default defineConfig({
  plugins: [{
    name: 'basta-online-loader',
    transformIndexHtml() {
      return [{ tag: 'script', attrs: { type: 'module', src: '/online.js' }, injectTo: 'body' }];
    }
  }]
});
