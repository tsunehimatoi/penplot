// Generate src/api/schema.d.ts from docs/design/openapi.json with openapi-typescript.
// openapi-typescript needs TypeScript 5's compiler API, so it lives in tools/openapi with its own
// node_modules (installed on first run).
import { execFileSync } from 'node:child_process'
import { existsSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const tools = resolve(root, 'tools/openapi')
const require = createRequire(resolve(tools, 'package.json'))
const spec = resolve(root, '../docs/design/openapi.json')
const out = resolve(root, 'src/api/schema.d.ts')

if (!existsSync(spec)) {
  console.error(`missing ${spec} — run: .venv/bin/python -m penplot.web dump-openapi > docs/design/openapi.json`)
  process.exit(1)
}
if (!existsSync(resolve(tools, 'node_modules/openapi-typescript'))) {
  console.log('installing openapi-typescript into tools/openapi …')
  execFileSync('npm', ['ci', '--no-audit', '--no-fund'], { cwd: tools, stdio: 'inherit', shell: process.platform === 'win32' })
}
const { default: generate, astToString, COMMENT_HEADER } = require('openapi-typescript')
const { factory } = require('typescript')
const ast = await generate(pathToFileURL(spec), {
  rootTypes: true,
  rootTypesNoSchemaPrefix: true,
  inject: "import type { FlowDocumentV2 as StudioDocument } from '../features/studio/doc/schema'",
  // The editor's normalized document keeps defaulted run and block properties optional.
  transform(_schema, { path }) {
    if (path === '#/components/schemas/FlowDocumentV2') {
      return factory.createTypeReferenceNode('StudioDocument')
    }
  },
})
writeFileSync(out, COMMENT_HEADER + astToString(ast))
