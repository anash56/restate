import assert from 'node:assert/strict'
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import test from 'node:test'
import { pruneRuntimeOnlyDependencies } from './prune-runtime-dependencies.mjs'

async function createPackage(root, packagePath, packageJson = {}) {
  const directory = join(root, 'node_modules', ...packagePath.split('/'))
  await mkdir(directory, { recursive: true })
  await writeFile(join(directory, 'package.json'), JSON.stringify(packageJson))
}

async function createFixture() {
  const root = await mkdtemp(join(tmpdir(), 'restate-runtime-prune-'))
  await mkdir(join(root, 'node_modules', '.prisma', 'client'), { recursive: true })
  await writeFile(join(root, 'node_modules', '.prisma', 'client', 'index.js'), 'export default {}')
  await createPackage(root, '@prisma/client', { name: '@prisma/client', version: '6.19.3' })
  await createPackage(root, 'prisma', {
    name: 'prisma',
    dependencies: { '@prisma/config': '6.19.3', '@prisma/engines': '6.19.3' },
  })
  await createPackage(root, '@prisma/config', {
    name: '@prisma/config',
    dependencies: { 'deepmerge-ts': '7.1.5', effect: '3.21.0', 'shared-config': '1.0.0' },
  })
  await createPackage(root, '@prisma/engines', {
    name: '@prisma/engines',
    dependencies: { '@prisma/debug': '6.19.3' },
  })
  await createPackage(root, '@prisma/debug', { name: '@prisma/debug' })
  await createPackage(root, 'deepmerge-ts', { name: 'deepmerge-ts' })
  await createPackage(root, 'effect', { name: 'effect' })
  await createPackage(root, 'shared-config', { name: 'shared-config' })
  await createPackage(root, 'runtime-consumer', {
    name: 'runtime-consumer',
    dependencies: { 'shared-config': '1.0.0' },
  })
  const packageLock = {
    lockfileVersion: 3,
    packages: {
      'node_modules/@prisma/client': {},
      'node_modules/prisma': {
        dependencies: { '@prisma/config': '6.19.3', '@prisma/engines': '6.19.3' },
      },
      'node_modules/@prisma/config': {
        dependencies: { 'deepmerge-ts': '7.1.5', effect: '3.21.0', 'shared-config': '1.0.0' },
      },
      'node_modules/@prisma/engines': { dependencies: { '@prisma/debug': '6.19.3' } },
      'node_modules/@prisma/debug': {},
      'node_modules/deepmerge-ts': {},
      'node_modules/effect': {},
      'node_modules/shared-config': {},
      'node_modules/runtime-consumer': { dependencies: { 'shared-config': '1.0.0' } },
    },
  }
  await writeFile(join(root, 'package-lock.json'), JSON.stringify(packageLock, null, 2))
  return root
}

test('removes the Prisma CLI tree and audited packages but preserves the generated runtime client', async () => {
  const root = await createFixture()
  try {
    const removed = await pruneRuntimeOnlyDependencies(root)
    assert.ok(removed.includes('node_modules/prisma'))
    assert.ok(removed.includes('node_modules/@prisma/config'))
    assert.ok(removed.includes('node_modules/deepmerge-ts'))
    assert.ok(removed.includes('node_modules/effect'))
    await assert.rejects(readFile(join(root, 'node_modules', 'prisma', 'package.json')))
    await assert.rejects(readFile(join(root, 'node_modules', '@prisma', 'config', 'package.json')))
    await assert.rejects(readFile(join(root, 'node_modules', 'deepmerge-ts', 'package.json')))
    await assert.rejects(readFile(join(root, 'node_modules', 'effect', 'package.json')))
    await readFile(join(root, 'node_modules', '@prisma', 'client', 'package.json'))
    await readFile(join(root, 'node_modules', '.prisma', 'client', 'index.js'))
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('preserves shared transitive dependencies required outside the Prisma CLI tree', async () => {
  const root = await createFixture()
  try {
    await pruneRuntimeOnlyDependencies(root)
    await readFile(join(root, 'node_modules', 'shared-config', 'package.json'))
    await readFile(join(root, 'node_modules', 'runtime-consumer', 'package.json'))
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('refuses to prune if the generated Prisma client is missing', async () => {
  const root = await createFixture()
  try {
    await rm(join(root, 'node_modules', '.prisma'), { recursive: true, force: true })
    await assert.rejects(
      pruneRuntimeOnlyDependencies(root),
      /generated Prisma client is missing/i,
    )
    await readFile(join(root, 'node_modules', 'prisma', 'package.json'))
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('is safe to execute repeatedly', async () => {
  const root = await createFixture()
  try {
    await pruneRuntimeOnlyDependencies(root)
    await pruneRuntimeOnlyDependencies(root)
    await readFile(join(root, 'node_modules', '@prisma', 'client', 'package.json'))
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})
