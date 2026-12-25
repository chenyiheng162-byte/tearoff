import { build } from 'esbuild'
import { join } from 'node:path'
import { ROOT } from './chain.mjs'

// The practice chain is a second file, fetched only when a visitor starts it.
for (const [entry, out] of [['web/app.js', 'web/bundle.js'], ['web/practice/index.js', 'web/practice.bundle.js']]) {
  await build({
    entryPoints: [join(ROOT, entry)], outfile: join(ROOT, out), external: ['./practice.bundle.js'],
    bundle: true, format: 'esm', target: 'es2022', minify: true, legalComments: 'none',
  })
  console.log(`${out} built`)
}
