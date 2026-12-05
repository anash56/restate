import { createReadStream } from 'node:fs'
import { mkdir, readdir, stat, unlink, writeFile } from 'node:fs/promises'
import { dirname, isAbsolute, relative, resolve, sep } from 'node:path'
import { Readable, Transform } from 'node:stream'
import {
  DeleteObjectCommand,
  GetObjectCommand,
  ListObjectsV2Command,
  PutObjectCommand,
  S3Client,
} from '@aws-sdk/client-s3'
import { LIMITS } from '@restate/contracts'

const MAX_ARTIFACT_BYTES = LIMITS.maxExportBytes

export interface StoredArtifact {
  key: string
  lastModified: Date
}

export interface ExportArtifactStore {
  put(key: string, content: Buffer, contentType: string): Promise<void>
  get(key: string): Promise<Buffer>
  open(key: string): Promise<{ stream: Readable; contentLength: number }>
  list(prefix: string): AsyncIterable<StoredArtifact>
  delete(key: string): Promise<void>
  close?(): Promise<void>
}

export class ArtifactNotFoundError extends Error {
  constructor() {
    super('Export artifact was not found.')
    this.name = 'ArtifactNotFoundError'
  }
}

function assertArtifactKey(key: string): string[] {
  const segments = key.split('/')
  if (
    key.length > 512 ||
    key.startsWith('/') ||
    key.includes('\\') ||
    segments.some((segment) => !/^[A-Za-z0-9._-]+$/.test(segment) || segment === '.' || segment === '..')
  ) {
    throw new TypeError('Export artifact key is invalid')
  }
  return segments
}

function resolveInside(root: string, key: string): string {
  const segments = assertArtifactKey(key)
  const target = resolve(root, ...segments)
  const pathFromRoot = relative(root, target)
  if (pathFromRoot === '' || pathFromRoot.startsWith(`..${sep}`) || pathFromRoot === '..' || isAbsolute(pathFromRoot)) {
    throw new TypeError('Export artifact key escapes its storage directory')
  }
  return target
}

export class LocalFilesystemArtifactStore implements ExportArtifactStore {
  private readonly root: string

  constructor(root: string) {
    if (!root.trim()) {
      throw new Error('EXPORT_STORAGE_DIRECTORY is required for filesystem storage')
    }
    this.root = resolve(root)
  }

  async put(key: string, content: Buffer): Promise<void> {
    if (content.byteLength > MAX_ARTIFACT_BYTES) {
      throw new RangeError('Export artifact exceeds the configured size limit')
    }
    const target = resolveInside(this.root, key)
    await mkdir(dirname(target), { recursive: true })
    await writeFile(target, content, { flag: 'wx', mode: 0o600 })
  }

  async get(key: string): Promise<Buffer> {
    const artifact = await this.open(key)
    return collectArtifact(artifact.stream)
  }

  async open(key: string): Promise<{ stream: Readable; contentLength: number }> {
    const target = resolveInside(this.root, key)
    let fileStats
    try {
      fileStats = await stat(target)
    } catch (error) {
      if (isFileNotFound(error)) {
        throw new ArtifactNotFoundError()
      }
      throw error
    }
    if (!fileStats.isFile() || fileStats.size > MAX_ARTIFACT_BYTES) {
      throw new RangeError('Stored export artifact is invalid or exceeds the size limit')
    }
    return {
      stream: limitArtifactStream(createReadStream(target)),
      contentLength: fileStats.size,
    }
  }

  async *list(prefix: string): AsyncIterable<StoredArtifact> {
    assertArtifactKey(prefix.endsWith('/') ? prefix.slice(0, -1) : prefix)
    const directory = resolveInside(this.root, prefix.endsWith('/') ? `${prefix}placeholder` : prefix)
    const rootDirectory = prefix.endsWith('/') ? dirname(directory) : directory
    const prefixPath = prefix.endsWith('/') ? prefix.slice(0, -1) : prefix
    const walk = async function* (
      directoryPath: string,
      keyPrefix: string,
    ): AsyncGenerator<StoredArtifact> {
      let entries
      try {
        entries = await readdir(directoryPath, { withFileTypes: true })
      } catch (error) {
        if (isFileNotFound(error)) {
          return
        }
        throw error
      }
      for (const entry of entries) {
        if (entry.isSymbolicLink()) {
          continue
        }
        const key = `${keyPrefix}/${entry.name}`
        const entryPath = resolve(directoryPath, entry.name)
        if (entry.isDirectory()) {
          yield* walk(entryPath, key)
        } else if (entry.isFile()) {
          const entryStats = await stat(entryPath)
          yield { key, lastModified: entryStats.mtime }
        }
      }
    }

    yield* walk(rootDirectory, prefixPath)
  }

  async delete(key: string): Promise<void> {
    const target = resolveInside(this.root, key)
    try {
      await unlink(target)
    } catch (error) {
      if (!isFileNotFound(error)) {
        throw error
      }
    }
  }
}

export class S3CompatibleArtifactStore implements ExportArtifactStore {
  private readonly client: S3Client
  private readonly bucket: string

  constructor(options: {
    endpoint?: string
    region: string
    bucket: string
    accessKeyId: string
    secretAccessKey: string
  }) {
    this.bucket = options.bucket
    this.client = new S3Client({
      region: options.region,
      ...(options.endpoint ? { endpoint: options.endpoint, forcePathStyle: true } : {}),
      credentials: {
        accessKeyId: options.accessKeyId,
        secretAccessKey: options.secretAccessKey,
      },
    })
  }

  async put(key: string, content: Buffer, contentType: string): Promise<void> {
    assertArtifactKey(key)
    if (content.byteLength > MAX_ARTIFACT_BYTES) {
      throw new RangeError('Export artifact exceeds the configured size limit')
    }
    await this.client.send(
      new PutObjectCommand({
        Bucket: this.bucket,
        Key: key,
        Body: content,
        ContentType: contentType,
        ServerSideEncryption: 'AES256',
      }),
    )
  }

  async get(key: string): Promise<Buffer> {
    const artifact = await this.open(key)
    return collectArtifact(artifact.stream)
  }

  async open(key: string): Promise<{ stream: Readable; contentLength: number }> {
    assertArtifactKey(key)
    let response
    try {
      response = await this.client.send(
        new GetObjectCommand({ Bucket: this.bucket, Key: key }),
      )
    } catch (error) {
      if (isS3NotFound(error)) {
        throw new ArtifactNotFoundError()
      }
      throw error
    }
    if (!isNodeReadable(response.Body)) {
      throw new ArtifactNotFoundError()
    }
    if (response.ContentLength === undefined || response.ContentLength > MAX_ARTIFACT_BYTES) {
      throw new RangeError('Stored export artifact is invalid or exceeds the size limit')
    }
    return {
      stream: limitArtifactStream(response.Body),
      contentLength: response.ContentLength,
    }
  }

  async *list(prefix: string): AsyncIterable<StoredArtifact> {
    if (prefix && !prefix.endsWith('/')) {
      throw new TypeError('S3 artifact listing prefix must end in a slash')
    }
    let continuationToken: string | undefined
    do {
      const response = await this.client.send(
        new ListObjectsV2Command({
          Bucket: this.bucket,
          Prefix: prefix,
          ...(continuationToken ? { ContinuationToken: continuationToken } : {}),
        }),
      )
      for (const object of response.Contents ?? []) {
        if (object.Key && object.LastModified) {
          yield { key: object.Key, lastModified: object.LastModified }
        }
      }
      continuationToken = response.IsTruncated ? response.NextContinuationToken : undefined
    } while (continuationToken)
  }

  async delete(key: string): Promise<void> {
    assertArtifactKey(key)
    await this.client.send(new DeleteObjectCommand({ Bucket: this.bucket, Key: key }))
  }

  async close(): Promise<void> {
    this.client.destroy()
  }
}

export function createExportArtifactStore(
  environment: NodeJS.ProcessEnv = process.env,
): ExportArtifactStore {
  const driver = environment.EXPORT_STORAGE_DRIVER ??
    (environment.NODE_ENV === 'production' ? undefined : 'filesystem')
  if (!driver) {
    throw new Error('EXPORT_STORAGE_DRIVER must be set to s3 in production')
  }

  if (driver === 'filesystem') {
    if (environment.NODE_ENV === 'production') {
      throw new Error('Filesystem export storage is development-only; configure private S3 storage')
    }
    return new LocalFilesystemArtifactStore(
      environment.EXPORT_STORAGE_DIRECTORY ?? '.data/exports',
    )
  }

  if (driver !== 's3') {
    throw new Error('EXPORT_STORAGE_DRIVER must be filesystem or s3')
  }

  const required = (name: string): string => {
    const value = environment[name]
    if (!value) {
      throw new Error(`${name} is required when EXPORT_STORAGE_DRIVER=s3`)
    }
    return value
  }

  const endpoint = environment.EXPORT_S3_ENDPOINT
  if (endpoint) {
    const url = new URL(endpoint)
    if (
      url.protocol !== 'https:' &&
      !(environment.NODE_ENV !== 'production' && url.protocol === 'http:' && isLoopback(url.hostname))
    ) {
      throw new Error('EXPORT_S3_ENDPOINT must use HTTPS outside local development')
    }
  }

  return new S3CompatibleArtifactStore({
    ...(endpoint ? { endpoint } : {}),
    region: required('EXPORT_S3_REGION'),
    bucket: required('EXPORT_S3_BUCKET'),
    accessKeyId: required('EXPORT_S3_ACCESS_KEY_ID'),
    secretAccessKey: required('EXPORT_S3_SECRET_ACCESS_KEY'),
  })
}

function isLoopback(hostname: string): boolean {
  return hostname === 'localhost' || hostname === '127.0.0.1' || hostname === '[::1]'
}

function isFileNotFound(error: unknown): boolean {
  return typeof error === 'object' && error !== null && 'code' in error && error.code === 'ENOENT'
}

function isS3NotFound(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    '$metadata' in error &&
    typeof error.$metadata === 'object' &&
    error.$metadata !== null &&
    'httpStatusCode' in error.$metadata &&
    error.$metadata.httpStatusCode === 404
  )
}

function limitArtifactStream(stream: Readable): Readable {
  let bytesRead = 0
  const limiter = new Transform({
    transform(chunk: Buffer | string, _encoding, callback) {
      const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
      bytesRead += buffer.byteLength
      if (bytesRead > MAX_ARTIFACT_BYTES) {
        callback(new RangeError('Stored export artifact exceeds the size limit'))
        return
      }

      callback(null, buffer)
    },
  })
  return stream.pipe(limiter)
}

function isNodeReadable(value: unknown): value is Readable {
  return value instanceof Readable
}

async function collectArtifact(stream: Readable): Promise<Buffer> {
  const chunks: Buffer[] = []
  for await (const chunk of stream) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk))
  }
  return Buffer.concat(chunks)
}
