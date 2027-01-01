import { resolve } from 'node:path';
import { defineConfig, externalizeDepsPlugin } from 'electron-vite';
import react from '@vitejs/plugin-react';
import pkg from './package.json';

const rawMirrorEnv = process.env.VOLPULSE_UPDATE_MIRROR_BASE_URL?.trim();
const injectedMirrorBaseUrl =
  rawMirrorEnv === undefined || rawMirrorEnv === ''
    ? undefined
    : /^(none|off|disabled)$/i.test(rawMirrorEnv)
      ? ''
      : rawMirrorEnv;

const updateMirrorDefine =
  injectedMirrorBaseUrl !== undefined
    ? { __VOLPULSE_UPDATE_MIRROR_BASE_URL__: JSON.stringify(injectedMirrorBaseUrl) }
    : {};

export default defineConfig({
  main: {
    plugins: [externalizeDepsPlugin(), {
      name: 'mac-payload-version',
      generateBundle() {
        if (process.platform !== 'darwin') return;
        this.emitFile({ type: 'asset', fileName: 'payload-version.json', source: JSON.stringify({
          name: pkg.name, version: pkg.version, electron: pkg.devDependencies.electron,
          platform: process.platform, arch: process.arch,
        }) });
      },
    }],
    define: updateMirrorDefine,
    resolve: {
      alias: {
        '@shared': resolve('src/shared'),
        '@core': resolve('src/core'),
        '@main': resolve('src/main'),
      },
    },
    build: {
      minify: true,
      rollupOptions: {
        input: {
          index: resolve('src/main/index.ts'),
          performanceWorker: resolve('src/main/performanceWorker.ts'),
          pluginWorker: resolve('src/main/plugins/workerEntry.ts'),
        },
        external: ['node:sqlite', 'original-fs'],
      },
    },
  },
  preload: {
    plugins: [externalizeDepsPlugin()],
    resolve: {
      alias: {
        '@shared': resolve('src/shared'),
      },
    },
    build: {
      minify: true,
    },
  },
  renderer: {
    root: resolve('src/renderer'),
    resolve: {
      alias: {
        '@shared': resolve('src/shared'),
        '@core': resolve('src/core'),
        '@renderer': resolve('src/renderer/src'),
      },
    },
    plugins: [react()],
    build: {
      minify: true,
      rollupOptions: {
        input: resolve('src/renderer/index.html'),
      },
    },
  },
});
