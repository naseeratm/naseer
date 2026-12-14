import tailwindcss from '@tailwindcss/vite';
import react from '@vitejs/plugin-react';
import path from 'path';
import { fileURLToPath } from 'url';
import { defineConfig } from 'vite';

const currentDir = typeof import.meta.dirname !== 'undefined'
  ? import.meta.dirname
  : path.dirname(fileURLToPath(import.meta.url));

export default defineConfig(() => {
  return {
    plugins: [react(), tailwindcss()],
    build: {
      // Vendor bundles and lazy-loaded studio modules are code-split via Rolldown.
      chunkSizeWarningLimit: 850,
      rolldownOptions: {
        output: {
          codeSplitting: {
            groups: [
              {
                name: 'react-vendor',
                test: /node_modules\/(?:react|react-dom|scheduler)\//,
              },
              {
                name: 'three-engine',
                test: /node_modules\/(?:three)\//,
              },
              {
                name: 'charts-vendor',
                test: /node_modules\/(?:recharts|d3-|victory|internmap|delaunator|robust-predicates)\//,
              },
              {
                name: 'icons-vendor',
                test: /node_modules\/(?:lucide-react)\//,
              },
              {
                name: 'document-tools',
                test: /node_modules\/(?:jszip|mammoth|pako)\//,
              },
              {
                name: 'studio-properties',
                test: /src\/components\/PropertiesPanel/,
              },
              {
                name: 'studio-exporters',
                test: /src\/utils\/exporter/,
              },
            ],
          },
        },
      },
    },
    resolve: {
      dedupe: ['react', 'react-dom'],
      alias: {
        '@': path.resolve(currentDir, '.'),
      },
    },
    optimizeDeps: {
      include: ['react', 'react-dom', 'lucide-react', 'recharts', 'three'],
    },
    server: {
      // HMR is disabled in AI Studio via DISABLE_HMR env var.
      // Do not modify—file watching is disabled to prevent flickering during agent edits.
      hmr: process.env.DISABLE_HMR !== 'true',
      // Disable file watching when DISABLE_HMR is true to save CPU during agent edits.
      watch: process.env.DISABLE_HMR === 'true' ? null : {},
      proxy: {
        '/api': {
          target: 'http://127.0.0.1:8000',
          changeOrigin: true,
        },
      },
    },
  };
});