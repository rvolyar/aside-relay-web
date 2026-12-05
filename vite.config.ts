import { defineConfig } from 'vite';
import react, { reactCompilerPreset } from '@vitejs/plugin-react';
import babel from '@rolldown/plugin-babel';
import stylex from '@stylexjs/unplugin';
import { viteStaticCopy } from 'vite-plugin-static-copy';
import pdfPackage from 'pdfjs-dist/package.json' with { type: 'json' };

const backendTarget = 'http://127.0.0.1:8800';

export default defineConfig({
  root: 'web',
  plugins: [
    stylex.vite({ useCSSLayers: true }),
    react(),
    babel({ presets: [reactCompilerPreset()] }),
    viteStaticCopy({
      targets: ['cmaps', 'standard_fonts', 'wasm', 'iccs'].map(folder => ({
        src: `../node_modules/pdfjs-dist/${folder}`,
        dest: `assets/pdfjs-${pdfPackage.version}`,
        rename: { stripBase: 2 },
      })),
    }),
  ],
  publicDir: false,
  build: { outDir: 'dist', emptyOutDir: true },
  server: {
    port: 5173,
    proxy: {
      '/api': backendTarget,
      '/ws': { target: 'ws://127.0.0.1:8800', ws: true },
      '/icons': backendTarget,
      '/vendor': backendTarget,
      '/sw.js': backendTarget,
      '/manifest.webmanifest': backendTarget
    }
  }
});
