import typescript from '@rollup/plugin-typescript'
import { nodeResolve } from '@rollup/plugin-node-resolve'
import commonjs from '@rollup/plugin-commonjs'
import dts from 'rollup-plugin-dts'

// Node built-ins are resolved by Node at runtime; keep them external.
const external = [
  /^node:/,
  'async_hooks',
  'fs',
  'path',
  'os',
  'util',
  'stream',
  'events',
  'crypto',
  'zlib',
]

const plugins = [
  nodeResolve({ extensions: ['.ts', '.js'] }),
  commonjs(),
  typescript({ tsconfig: './tsconfig.json' }),
]

const config = [
  // CJS — Node require()
  {
    input: 'src/index.ts',
    output: {
      file: 'dist/index.js',
      format: 'cjs',
      exports: 'named',
      sourcemap: true,
    },
    plugins,
    external,
  },
  // ESM — 现代打包器 / 原生 ESM 消费者，可被 tree-shake
  {
    input: 'src/index.ts',
    output: {
      file: 'dist/index.mjs',
      format: 'es',
      sourcemap: true,
    },
    plugins,
    external,
  },
  // Type declarations — single bundled .d.ts
  {
    input: 'src/index.ts',
    output: { file: 'dist/index.d.ts', format: 'es' },
    plugins: [dts({ tsconfig: './tsconfig.build.json', respectExternal: true })],
    external,
  },
]

export default config
