import { access, readFile, rm } from 'node:fs/promises'
import { resolve } from 'node:path'
import { pathToFileURL } from 'node:url'

const PRISMA_CLI_PACKAGE = 'node_modules/prisma'
const KNOWN_UNWANTED_PACKAGE_NAMES = ['prisma', '@prisma/config', 'deepmerge-ts', 'effect']

function pathsForPackageNames(packages, packageNames) {
  return Object.keys(packages).filter((packagePath) =>
    packageNames.some((name) =>
      packagePath === `node_modules/${name}` || packagePath.endsWith(`/node_modules/${name}`),
    ),
  )
}

async function pathExists(path) {
  try {
    await access(path)
    return true
  } catch {
    return false
  }
}

function packageFilesystemPath(nodeModulesPath, packageLockPath) {
  if (!packageLockPath.startsWith('node_modules/')) {
    throw new Error(`Unexpected package-lock path: ${packageLockPath}`)
  }
  return resolve(nodeModulesPath, ...packageLockPath.slice('node_modules/'.length).split('/'))
}

function dependencyNames(metadata) {
  return new Set([
    ...Object.keys(metadata.dependencies ?? {}),
    ...Object.keys(metadata.optionalDependencies ?? {}),
  ])
}

function resolveDependencyPath(packages, fromPackagePath, dependencyName) {
  let current = fromPackagePath
  while (true) {
    const candidate = `${current}/node_modules/${dependencyName}`
    if (packages[candidate]) {
      return candidate
    }
    const parentBoundary = current.lastIndexOf('/node_modules/')
    if (parentBoundary < 0) {
      break
    }
    current = current.slice(0, parentBoundary)
  }
  const rootCandidate = `node_modules/${dependencyName}`
  return packages[rootCandidate] ? rootCandidate : null
}

export async function pruneRuntimeOnlyDependencies(projectRoot = process.cwd()) {
  const root = resolve(projectRoot)
  const nodeModulesPath = resolve(root, 'node_modules')
  const configuredLockPath = process.env.RESTATE_PRUNE_LOCKFILE ?? 'package-lock.json'
  const packageLockPath = resolve(root, configuredLockPath)
  const generatedClientPath = resolve(nodeModulesPath, '.prisma', 'client', 'index.js')
  const prismaClientPackagePath = resolve(nodeModulesPath, '@prisma', 'client', 'package.json')

  if (!(await pathExists(packageLockPath))) {
    throw new Error('package-lock.json is required to safely identify the Prisma CLI dependency tree.')
  }
  if (!(await pathExists(prismaClientPackagePath))) {
    throw new Error('The @prisma/client runtime package is missing; refusing to prune the image.')
  }
  if (!(await pathExists(generatedClientPath))) {
    throw new Error('The generated Prisma client is missing; refusing to prune the image.')
  }

  const lock = JSON.parse(await readFile(packageLockPath, 'utf8'))
  const packages = lock.packages
  if (!packages || typeof packages !== 'object') {
    throw new Error('package-lock.json does not contain a packages map.')
  }

  const prismaCliMetadata = packages[PRISMA_CLI_PACKAGE]
  const removable = new Set()
  const queue = []

  if (prismaCliMetadata) {
    removable.add(PRISMA_CLI_PACKAGE)
    queue.push(PRISMA_CLI_PACKAGE)
  }

  while (queue.length > 0) {
    const parentPath = queue.shift()
    const metadata = packages[parentPath]
    if (!metadata) {
      continue
    }
    for (const dependencyName of dependencyNames(metadata)) {
      const dependencyPath = resolveDependencyPath(packages, parentPath, dependencyName)
      if (dependencyPath && !removable.has(dependencyPath)) {
        removable.add(dependencyPath)
        queue.push(dependencyPath)
      }
    }
  }

  // Also cover the audited package names if the lockfile changes their install location.
  const auditedPackagePaths = pathsForPackageNames(packages, KNOWN_UNWANTED_PACKAGE_NAMES)
  for (const packagePath of auditedPackagePaths) {
    removable.add(packagePath)
  }

  const parents = new Map()
  for (const [parentPath, metadata] of Object.entries(packages)) {
    if (!parentPath.startsWith('node_modules/')) {
      continue
    }
    for (const dependencyName of dependencyNames(metadata)) {
      const dependencyPath = resolveDependencyPath(packages, parentPath, dependencyName)
      if (dependencyPath) {
        const values = parents.get(dependencyPath) ?? []
        values.push(parentPath)
        parents.set(dependencyPath, values)
      }
    }
  }

  // Preserve any shared transitive package still required by an installed package
  // outside the Prisma CLI tree, along with that package's own dependencies.
  const protectedPaths = new Set()
  for (const packagePath of removable) {
    if (packagePath === PRISMA_CLI_PACKAGE) {
      continue
    }
    for (const parentPath of parents.get(packagePath) ?? []) {
      if (!removable.has(parentPath) && await pathExists(packageFilesystemPath(nodeModulesPath, parentPath))) {
        protectedPaths.add(packagePath)
        break
      }
    }
  }

  const protectQueue = [...protectedPaths]
  while (protectQueue.length > 0) {
    const parentPath = protectQueue.shift()
    const metadata = packages[parentPath]
    if (!metadata) {
      continue
    }
    for (const dependencyName of dependencyNames(metadata)) {
      const dependencyPath = resolveDependencyPath(packages, parentPath, dependencyName)
      if (dependencyPath && removable.has(dependencyPath) && !protectedPaths.has(dependencyPath)) {
        protectedPaths.add(dependencyPath)
        protectQueue.push(dependencyPath)
      }
    }
  }

  const removalPaths = [...removable]
    .filter((packagePath) => !protectedPaths.has(packagePath))
    .sort((left, right) => right.length - left.length)

  for (const packagePath of removalPaths) {
    await rm(packageFilesystemPath(nodeModulesPath, packagePath), { recursive: true, force: true })
  }

  const remainingAuditedPackages = []
  for (const packagePath of auditedPackagePaths) {
    if (await pathExists(packageFilesystemPath(nodeModulesPath, packagePath))) {
      remainingAuditedPackages.push(packagePath)
    }
  }
  if (remainingAuditedPackages.length > 0) {
    throw new Error(
      `Audited Prisma CLI packages remain in the runtime tree: ${remainingAuditedPackages.join(', ')}`,
    )
  }

  // The CLI can go; the generated client and its runtime loader must stay.
  if (!(await pathExists(prismaClientPackagePath)) || !(await pathExists(generatedClientPath))) {
    throw new Error('Prisma runtime files were removed unexpectedly during dependency pruning.')
  }

  return removalPaths.filter((packagePath) => removable.has(packagePath))
}

const invokedPath = process.argv[1] ? resolve(process.argv[1]) : ''
if (invokedPath && import.meta.url === pathToFileURL(invokedPath).href) {
  try {
    const removed = await pruneRuntimeOnlyDependencies()
    console.log(`Runtime dependency pruning complete; removed ${removed.length} Prisma CLI packages.`)
    console.log('Verified: @prisma/client and the generated .prisma/client runtime remain available.')
  } catch (error) {
    console.error(error instanceof Error ? error.message : 'Runtime dependency pruning failed.')
    process.exitCode = 1
  }
}

