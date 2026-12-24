import { build } from 'esbuild'
import { join } from 'node:path'
import { ROOT } from './chain.mjs'

await build({
  entryPoints: [join(ROOT, 'web/app.js')], outfile: join(ROOT, 'web/bundle.js'),
  bundle: true, format: 'esm', target: 'es2022', minify: true, legalComments: 'none',
})
console.log('web/bundle.js built')
