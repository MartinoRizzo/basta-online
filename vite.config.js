
import { defineConfig } from 'vite';

export default defineConfig({
  base: '/basta-online/',
  plugins: [{
    name: 'basta-online-loader',
    transformIndexHtml() {
      return [{
        tag: 'script',
        attrs: {
          type: 'module',
          src: 'online.js'
        },
        injectTo: 'body'
      }];
    }
  }]
});

