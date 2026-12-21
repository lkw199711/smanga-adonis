import fs from 'node:fs/promises'
import path from 'node:path'
import { createHash, randomUUID } from 'node:crypto'
import { setTimeout as delay } from 'node:timers/promises'
import prisma from '#start/prisma'
import { findMetadataCharacter, get_config, is_img, path_cache } from '#utils/index'
import { LibraryPathContext, isWithinLibraryDirectory } from '#services/library_path_service'
import { addTask } from './queue_service.js'
import { pathJobExists } from './queue/sql_queue_repository.js'
import ScanDiscoveryService from './scan/scan_discovery_service.js'
import { mangaScanInput } from './scan/scan_incremental_service.js'
import { parseMetadataProfileConfig, resolveScanEngine } from './scan/scan_config_service.js'
import { normalizeMetadataProfile } from './scan/scan_template_service.js'
import {
  fetchToptoon,
  parseToptoonCatalog,
  parseToptoonReader,
  chapterKey,
  ToptoonRequestError,
  type ToptoonCatalog,
} from './toptoon_source.js'
import {
  archiveHistory,
  assertUnchanged,
  fileTitle,
  inspectPageImages,
  inspectPages,
  inventoryToptoon,
  linkForWork,
  makeJpeg,
  missing,
  packChapter,
  readOptionalJson,
  workDirectory,
  zipPages,
  type Page,
} from './toptoon_files.js'

export type ToptoonInput = {
  sourcePath: string
  outputPath?: string
  scanAfterOrganize?: boolean
  pathId?: number
  url?: string
  html?: string
  referencePath?: string
  workPath?: string
  expectedPages?: Record<string, number>
  bindings?: Record<string, string>
  downloadAppendix?: boolean
}

type ChapterPlan = {
  id: string
  title: string
  name: string
  pubDate: string
  pages: Page[]
  expected?: number
  issues: string[]
  sources: string[]
  referenceBase?: string
  appendixUrl?: string
}
type Plan = {
  source: string
  target: string
  work: string
  pathId?: number
  book: ToptoonCatalog
  chapters: ChapterPlan[]
  assets?: string[]
  preparation?: {
    reference?: string
    covers: string[]
    hasCatalogHtml: boolean
  }
}
type Status = {
  phase:
    | 'queued'
    | 'checking'
    | 'blocked'
    | 'ready'
    | 'organizing'
    | 'published'
    | 'done'
    | 'failed'
  stage?: 'appendix' | 'decoding' | 'artwork' | 'packing'
  title?: string
  target?: string
  scanOptions?: ScanOption[]
  scanPathId?: number | null
  localSources?: string[]
  chapters?: {
    id: string
    title: string
    expected?: number
    count: number
    sources: string[]
    issues: string[]
    pendingAppendix?: boolean
  }[]
  issues?: string[]
  historyCandidateCount?: number
  historyCount?: number
  estimatedOutputBytes?: number
  estimatedWorkBytes?: number
  completed?: number
}

type ScanOption = { id: number; label: string; path: string }
type ScanStatus = { phase: 'queued' | 'scanning' | 'done' | 'failed'; issue?: string }

function libraryPaths(pathId?: number) {
  return prisma.path.findMany({
    where: {
      pathId,
      deleteFlag: 0,
      media: { deleteFlag: 0, isCloudMedia: 0, mediaType: { not: 1 } },
    },
    include: { media: true, storageRoot: true },
    orderBy: { pathId: 'asc' },
  })
}

type LibraryRecord = Awaited<ReturnType<typeof libraryPaths>>[number]

function libraryOption(record: LibraryRecord, directory: string): ScanOption {
  return { id: record.pathId, label: `${record.media.mediaName} · ${directory}`, path: directory }
}

export async function topToonTargets() {
  return (await libraryPaths()).flatMap((record) => {
    try {
      return [libraryOption(record, new LibraryPathContext(record).resolve(record.pathContent))]
    } catch {
      return []
    }
  })
}

async function libraryDirectory(record: LibraryRecord) {
  const metadata = parseMetadataProfileConfig(
    record.metadataProfileConfig,
    normalizeMetadataProfile(record.metadataProfileKey)
  )
  if (!metadata.sources.includes('smanga'))
    throw new Error('入库路径的元数据识别需要启用 Smanga 元数据')
  const context = new LibraryPathContext(record)
  const configured = context.scanDirectory(record.pathContent)
  return { context, root: await directory(configured), parent: path.resolve(configured), record }
}

async function targetDirectory(pathId: number) {
  const [record] = await libraryPaths(pathId)
  if (!record) throw new Error('请选择可用的本地连载媒体库路径')
  return libraryDirectory(record)
}

async function matchingScanPaths(target: string) {
  const matches = await Promise.all(
    (await libraryPaths()).map(async (record) => {
      try {
        const { root, parent } = await libraryDirectory(record)
        if (path.relative(root, target) && isWithinLibraryDirectory(root, target))
          return libraryOption(record, parent)
      } catch {
        return undefined
      }
    })
  )
  return matches.filter((option): option is ScanOption => !!option)
}

async function outputDirectory(input: ToptoonInput) {
  if (input.outputPath) return directory(input.outputPath)
  // 已排队的旧预检以媒体库路径作为输出目录。
  if (input.pathId) return (await targetDirectory(input.pathId)).root
  throw new Error('请填写 Smanga 服务端上的整理目录')
}

async function checkOutputWritable(output: string) {
  let probe: string | undefined
  try {
    probe = await fs.mkdtemp(path.join(output, '.smanga-toptoon-'))
  } catch {
    throw new Error(`Smanga 服务端无法写入整理目录：${output}`)
  } finally {
    if (probe) await fs.rmdir(probe)
  }
}

async function directory(input: string) {
  if (!path.isAbsolute(input)) throw new Error('请输入 Smanga 服务端可访问的绝对目录')
  const resolved = await fs.realpath(input)
  if (!(await fs.stat(resolved)).isDirectory()) throw new Error(`目录不可用：${input}`)
  return resolved
}

function draftDir(id: string) {
  if (!/^[0-9a-f-]{36}$/.test(id)) throw new Error('整理计划无效')
  return path.join(path_cache(), 'toptoon-imports', id)
}

async function writeDraftFile(file: string, value: string | Buffer) {
  const temporary = `${file}.${randomUUID()}.tmp`
  try {
    await fs.writeFile(temporary, value, { flag: 'wx' })
    await fs.rename(temporary, file)
  } finally {
    await fs.unlink(temporary).catch(missing)
  }
}

async function publishStaging(staging: string, target: string) {
  for (let attempt = 0; ; attempt++) {
    if (await fs.lstat(target).catch(missing)) throw new Error('目标漫画目录已存在')
    try {
      await fs.rename(staging, target)
      return
    } catch (error) {
      const { code } = error as NodeJS.ErrnoException
      if (
        process.platform !== 'win32' ||
        attempt === 4 ||
        !/^(EPERM|EACCES|EBUSY)$/.test(code ?? '')
      )
        throw error
      await delay(60 * 2 ** attempt)
    }
  }
}

const writeJson = (file: string, value: unknown) => writeDraftFile(file, JSON.stringify(value))

async function readJson<T>(file: string): Promise<T> {
  return JSON.parse(await fs.readFile(file, 'utf8'))
}

const setStatus = (id: string, status: Status) =>
  writeJson(path.join(draftDir(id), 'status.json'), status)
const scanStatusFile = (id: string) => path.join(draftDir(id), 'scan-status.json')
const setScanStatus = (id: string, status: ScanStatus) => writeJson(scanStatusFile(id), status)
const readScanStatus = (id: string) => readJson<ScanStatus>(scanStatusFile(id)).catch(missing)
const scanJobName = (id: string) => `toptoon_scan_${id}`
const cachedAsset = (cache: string, name: string, legacy = false) =>
  path.join(cache, legacy ? 'artwork' : 'artwork-v2', name)
const catalogHtmlFile = (cache: string) => path.join(cache, 'catalog.html')

function summarizeChapters(chapters: ChapterPlan[]): NonNullable<Status['chapters']> {
  return chapters.map((row) => ({
    id: row.id,
    title: row.title,
    expected: row.expected,
    count: row.pages.length,
    sources: row.sources,
    issues: row.issues,
    pendingAppendix: Boolean(row.appendixUrl && !row.pages.length),
  }))
}

export async function createToptoonDraft(input: ToptoonInput, userId: number) {
  const id = randomUUID()
  const dir = draftDir(id)
  await fs.mkdir(dir, { recursive: true })
  await writeJson(path.join(dir, 'owner.json'), { userId })
  await writeJson(path.join(dir, 'input.json'), input)
  await setStatus(id, { phase: 'queued' })
  return id
}

export async function readToptoonDraft(id: string, userId: number) {
  const state = await readJson<{ userId: number }>(path.join(draftDir(id), 'owner.json')).catch(
    missing
  )
  if (!state || state.userId !== userId) return null
  const status = await readJson<Status>(path.join(draftDir(id), 'status.json')).catch(missing)
  if (!status) return null
  let scan: ScanStatus | undefined
  if (status.phase === 'published') {
    // 旧计划已发布，记录的错误属于入库阶段。
    status.phase = 'done'
    const plan = await readJson<Plan>(path.join(draftDir(id), 'plan.json')).catch(missing)
    if (!plan) return null
    status.scanPathId = plan.pathId
    scan = { phase: 'failed', issue: status.issues?.join('；') || '请继续扫描已发布的漫画' }
    status.issues = []
  } else if (status.phase === 'done' && status.scanPathId === undefined) {
    scan = { phase: 'done' }
  }
  if (status.phase === 'done' && status.scanPathId) {
    const saved = (await readScanStatus(id)) ?? scan
    const active = saved?.phase !== 'done' && (await pathJobExists(scanJobName(id)))
    if (active) {
      scan = { phase: saved?.phase === 'scanning' ? 'scanning' : 'queued' }
    } else if (saved?.phase === 'scanning') {
      scan = { phase: 'failed', issue: '扫描任务已停止，请重试入库' }
    } else if (!saved && !(await pathJobExists(await topToonJobName(id)))) {
      scan = { phase: 'failed', issue: '扫描任务尚未提交，请重试入库' }
    } else {
      scan = saved ?? { phase: 'queued' }
    }
  }
  return { ...status, scan }
}

function bookFromReference(meta: any): ToptoonCatalog {
  if (
    !meta?.title ||
    !Array.isArray(meta.chapters) ||
    !meta.chapters.length ||
    meta.chapters.some((chapter: any) => !chapter?.name)
  ) {
    throw new Error('对照目录缺少可读的顶通作品元数据')
  }
  return {
    id: meta.sourceId,
    title: meta.title,
    author: meta.author,
    describe: meta.describe,
    star: meta.star,
    publishDate: meta.publishDate,
    tags: meta.tags ?? [],
    assets: [],
    character: (meta.character ?? []).map((item: any) => ({
      name: item.name,
      description: item.description,
    })),
    chapters: meta.chapters.map((row: any, index: number) => ({
      id: String(row.sourceId ?? `local-${index + 1}`),
      order: index + 1,
      title: row.name.trim(),
      pubDate: row.pubDate,
      images: Array.isArray(row.images) ? row.images : [],
    })),
  }
}

async function readReferenceMeta(reference: string | undefined) {
  if (!reference) return undefined
  const metadata = path.join(reference, '.smanga')
  if ((await fs.realpath(metadata).catch(missing)) !== metadata) {
    throw new Error('对照目录缺少本地 .smanga 元数据目录')
  }
  return (
    (await readOptionalJson(path.join(metadata, 'info.json'))) ??
    (await readOptionalJson(path.join(metadata, 'meta.json')))
  )
}

async function appendixPages(readingUrl: string, cache: string): Promise<Page[]> {
  const urls = parseToptoonReader((await fetchToptoon(readingUrl, 'reader')).toString('utf8'))
  if (!urls.length || new Set(urls).size !== urls.length || urls.length > 500)
    throw new Error('未读到完整的後記页图清单，请检查会话或导入本地章包')
  const pages: Page[] = []
  for (const [index, url] of urls.entries()) {
    const file = path.join(cache, `appendix-${index + 1}.jpg`)
    const source = await fetchToptoon(url, 'image')
    const jpeg = await makeJpeg(source)
    await fs.writeFile(file, jpeg)
    const info = await fs.stat(file)
    pages.push({
      file,
      number: index + 1,
      extension: '.jpg',
      stamp: { size: info.size, mtime: info.mtimeMs, device: info.dev, inode: info.ino },
    })
  }
  return pages
}

async function assetFile(local: string | undefined, remote?: string) {
  const info = local ? await fs.lstat(local).catch(missing) : undefined
  if (local && info?.isFile() && info.size <= 24 * 1024 ** 2)
    return makeJpeg(await fs.readFile(local))
  if (remote) return makeJpeg(await fetchToptoon(remote, 'image'))
  throw new Error('图片缺失')
}

function assetError(error: unknown) {
  return error instanceof ToptoonRequestError ? error.message : '图片缺失或无法解码'
}

async function pooled<T>(items: T[], operation: (item: T) => Promise<void>) {
  let next = 0
  await Promise.all(
    Array.from({ length: Math.min(4, items.length) }, async () => {
      while (next < items.length) await operation(items[next++])
    })
  )
}

async function prepareArtwork(
  cache: string,
  plan: Plan,
  preparation: NonNullable<Plan['preparation']>
) {
  const { reference } = preparation
  const referenceMeta = await readReferenceMeta(reference)
  const metaDir = reference && path.join(reference, '.smanga')
  const book = preparation.hasCatalogHtml
    ? parseToptoonCatalog(await fs.readFile(catalogHtmlFile(cache), 'utf8'))
    : bookFromReference(referenceMeta)
  if (
    book.title !== plan.book.title ||
    book.chapters.length !== plan.chapters.length ||
    book.chapters.some(
      (row, index) => row.id !== plan.chapters[index].id || row.title !== plan.chapters[index].title
    )
  ) {
    throw new Error('顶通作品目录或对照元数据已变化，请重新预检')
  }

  const assets: string[] = []
  const issues: string[] = []
  await fs.mkdir(cachedAsset(cache, '.smanga'), { recursive: true })
  const cacheImage = async (name: string, local?: string, remote?: string) => {
    const target = cachedAsset(cache, name)
    const existing = await fs.lstat(target).catch(missing)
    if (!existing?.isFile() || !existing.size) {
      await writeDraftFile(target, await assetFile(local, remote))
    }
    assets.push(name)
    return target
  }

  const main = await cacheImage(
    '.smanga/cover.jpg',
    !book.cover && metaDir ? path.join(metaDir, 'cover.jpg') : undefined,
    book.cover
  ).catch((error) => {
    const detail =
      !book.cover && !metaDir
        ? '目录中未找到作品主封面链接，请提供有主封面的已整理对照目录'
        : assetError(error)
    issues.push(`漫画官方主封面：${detail}`)
  })
  const historyCount = main
    ? await archiveHistory(
        preparation.covers,
        cachedAsset(cache, '.smanga'),
        await fs.readFile(main)
      )
    : undefined
  for (let index = 0; index < (historyCount ?? 0); index++) assets.push(`.smanga/cover${index}.jpg`)

  const referenceNames = new Set(
    reference
      ? (await fs.readdir(reference, { withFileTypes: true }))
          .filter((file) => file.isFile())
          .map((file) => file.name)
      : []
  )
  const chapterCovers = book.chapters.map((chapter, chapterIndex) => {
    const row = plan.chapters[chapterIndex]
    const base = row.referenceBase ?? row.name
    const count = Math.max(chapter.images.length, referenceNames.has(`${base}-1.jpg`) ? 2 : 1)
    return { row, base, images: chapter.images, count }
  })
  const filenames = new Set<string>()
  const coverFilename = (name: string, index: number) => `${name}${index ? `-${index}` : ''}.jpg`
  for (const { row, count } of chapterCovers) {
    for (let index = 0; index < count; index++) {
      const name = coverFilename(row.name, index).toLowerCase()
      if (filenames.has(name)) row.issues.push('章节封面输出文件名重复')
      filenames.add(name)
    }
  }
  if (chapterCovers.some(({ row }) => row.issues.length))
    return { book, assets, issues, historyCount }
  await pooled(chapterCovers, async ({ row, base, images, count }) => {
    for (let index = 0; index < count; index++) {
      try {
        await cacheImage(
          coverFilename(row.name, index),
          reference && path.join(reference, coverFilename(base, index)),
          images[index]
        )
      } catch (error) {
        row.issues.push(`官网章节封面第 ${index + 1} 张：${assetError(error)}`)
      }
    }
  })
  if (issues.length || chapterCovers.some(({ row }) => row.issues.length))
    return { book, assets, issues, historyCount }

  const artwork = new Map(book.assets.map((item) => [item.name, item.url]))
  const referenceFiles = metaDir
    ? (await fs.readdir(metaDir, { withFileTypes: true }))
        .filter((entry) => entry.isFile() && is_img(entry.name))
        .map((entry) => entry.name)
    : []
  for (const file of referenceFiles) {
    if (/^(?:banner|thumbnail)\d+\.jpg$/i.test(file) && !artwork.has(file)) artwork.set(file, '')
  }

  const originalCharacters = Array.isArray(referenceMeta?.character) ? referenceMeta.character : []
  const referencePortraits = new Map(
    referenceFiles.map((file) => [
      findMetadataCharacter(originalCharacters, file, referenceFiles),
      file,
    ])
  )
  const portraitNames = new Set<string>()
  const characters: ToptoonCatalog['character'] = []
  for (const [index, { name, description, image }] of book.character.entries()) {
    const character: ToptoonCatalog['character'][number] = { name, description }
    characters.push(character)
    const base = fileTitle(`character-${name}`)
    let file = `${base}.jpg`
    for (let suffix = 2; portraitNames.has(file.toLowerCase()); suffix++) {
      file = `${base}-${suffix}.jpg`
    }
    portraitNames.add(file.toLowerCase())

    const original = originalCharacters[index]
    const portrait = !preparation.hasCatalogHtml && original && referencePortraits.get(original)
    const local = metaDir && portrait ? path.join(metaDir, portrait) : undefined
    if (image || local) {
      try {
        await cacheImage(`.smanga/${file}`, local, image)
        character.file = file
      } catch {
        // Keep the card's text if its optional portrait could not be read.
      }
    }
  }
  book.character = characters
  await pooled(
    [...artwork].filter(([name]) => /^(?:banner|thumbnail)\d+\.jpg$/i.test(name)),
    async ([name, url]) => {
      await cacheImage(`.smanga/${name}`, metaDir && path.join(metaDir, name), url).catch(() => {})
    }
  )
  return { book, assets, issues, historyCount }
}

export async function preflightToptoon(id: string) {
  const cache = draftDir(id)
  const previous = await readJson<Status>(path.join(cache, 'status.json'))
  if (previous.phase !== 'queued' && previous.phase !== 'checking') return
  const requestFile = path.join(cache, 'input.json')
  const input = await readJson<ToptoonInput>(requestFile)
  await setStatus(id, { phase: 'checking' })
  try {
    const source = await directory(input.sourcePath)
    const reference = input.referencePath ? await directory(input.referencePath) : undefined
    const referenceMeta = await readReferenceMeta(reference)
    const html =
      input.html || (input.url ? (await fetchToptoon(input.url, 'catalog')).toString('utf8') : '')
    const book = html ? parseToptoonCatalog(html, false) : bookFromReference(referenceMeta)
    if (
      referenceMeta?.title &&
      referenceMeta.title.normalize('NFC') !== book.title.normalize('NFC')
    )
      throw new Error('顶通目录和对照目录属于不同作品')
    const output = await outputDirectory(input)
    const target = path.join(output, fileTitle(book.title))
    if (isWithinLibraryDirectory(source, target) || isWithinLibraryDirectory(target, source))
      throw new Error('源漫画目录与正式输出目录不能重叠')
    if (await fs.lstat(target).catch(missing)) throw new Error(`目标漫画目录已存在：${target}`)
    const scanRequested = input.scanAfterOrganize ?? (!input.outputPath && !!input.pathId)
    const scanOptions = scanRequested ? await matchingScanPaths(target) : undefined
    const scanPathId =
      scanOptions?.find((option) => option.id === input.pathId)?.id ??
      (!input.pathId && scanOptions?.length === 1 ? scanOptions[0].id : undefined)
    const work = input.workPath
      ? await directory(input.workPath)
      : path.join(source, '.smanga', 'work')
    const scanned = await inventoryToptoon(source)
    const referenceFiles = reference ? await fs.readdir(reference, { withFileTypes: true }) : []
    const referenceZips = new Map(
      referenceFiles
        .filter((entry) => entry.isFile() && /\.(zip|cbz)$/i.test(entry.name))
        .map((entry) => [chapterKey(path.parse(entry.name).name), entry.name])
    )
    const chapters: ChapterPlan[] = []
    const names = new Set<string>()
    const imageNames = new Set<string>()
    const usedLocal = new Set<string>()
    const issues = scanned.unclassified.length
      ? [`无法识别的页图：${scanned.unclassified.slice(0, 10).join('、')}`]
      : []
    if (scanRequested && !scanPathId) {
      issues.push(
        scanOptions?.length
          ? '请选择与整理目录匹配的媒体库路径'
          : '整理目录未匹配到启用 Smanga 元数据的媒体库路径。可以关闭扫描入库，或选择媒体库内的目录'
      )
    }
    const localSources = [...scanned.chapters.keys()]
    for (const chapter of book.chapters) {
      const key = chapterKey(chapter.title)
      const bind = input.bindings?.[chapter.id] || key
      const local = scanned.chapters.get(bind)
      const row: ChapterPlan = {
        id: chapter.id,
        title: chapter.title,
        name: fileTitle(chapter.title),
        pubDate: chapter.pubDate,
        pages: local?.pages ?? [],
        sources: local?.sources ?? [],
        issues: [...(local?.issues ?? [])],
        expected: local?.expected,
      }
      const collision = row.name.normalize('NFC').toLowerCase()
      if (names.has(collision)) row.issues.push('章节输出文件名重复')
      names.add(collision)
      for (let index = 0; index < Math.max(1, chapter.images.length); index++) {
        const imageName = `${collision}${index ? `-${index}` : ''}.jpg`
        if (imageNames.has(imageName)) row.issues.push('章节封面输出文件名重复')
        imageNames.add(imageName)
      }
      if (local && usedLocal.has(bind)) row.issues.push('同一本地章节匹配了多个顶通章节')
      if (local) usedLocal.add(bind)
      try {
        const ref = referenceZips.get(key)
        if (ref) row.referenceBase = path.parse(ref).name
        if (reference && ref && (!row.expected || (key === '後記' && !row.pages.length))) {
          const pages = (await zipPages(path.join(reference, ref))).sort(
            (a, b) => a.number - b.number
          )
          if (row.expected === undefined && pages.length) row.expected = pages.length
          if (key === '後記' && !row.pages.length) {
            row.pages = pages
            row.sources = [ref]
          }
        }
        if (!row.pages.length && key === '後記' && input.downloadAppendix) {
          if (!chapter.readingUrl || !chapter.free)
            throw new Error('目录未提供可验证的免费後記阅读链接，请导入本地章包')
          row.appendixUrl = chapter.readingUrl
        }
      } catch (error) {
        row.issues.push((error as Error).message)
      }
      row.expected ??= input.expectedPages?.[chapter.id]
      chapters.push(row)
    }
    for (const row of chapters) {
      if (row.appendixUrl) continue
      const foldersWithoutCover = row.sources.filter((source) =>
        scanned.foldersWithoutCover.has(source)
      )
      row.issues.push(...inspectPages(row.pages, row.expected, foldersWithoutCover))
    }
    const estimatedOutputBytes = chapters.reduce(
      (total, row) =>
        total + row.pages.reduce((bytes, page) => bytes + (page.bytes ?? page.stamp.size) + 256, 0),
      0
    )
    const estimateWorkBytes = (canLink: (page: Page) => boolean) =>
      Math.max(
        0,
        ...chapters.map((row) =>
          [
            ...new Map(
              row.pages
                .filter((page) => !isWithinLibraryDirectory(source, page.file) || !canLink(page))
                .map((page) => [page.file, page.stamp.size])
            ).values(),
          ].reduce((sum, size) => sum + size, 0)
        )
      )
    let estimatedWorkBytes = estimateWorkBytes(() => process.platform === 'linux')
    if (!issues.length && chapters.every((row) => !row.issues.length)) {
      await checkOutputWritable(output)
      const probe = await workDirectory(work)
      try {
        const sourceDevices = new Map<number, Page>()
        for (const row of chapters) {
          for (const page of row.pages) {
            if (
              isWithinLibraryDirectory(source, page.file) &&
              !sourceDevices.has(page.stamp.device)
            ) {
              sourceDevices.set(page.stamp.device, page)
            }
          }
        }
        const linkedDevices = new Set<number>()
        for (const [device, page] of sourceDevices) {
          if (await linkForWork(page.file, path.join(probe, `probe-${device}`)))
            linkedDevices.add(device)
        }
        estimatedWorkBytes = estimateWorkBytes((page) => linkedDevices.has(page.stamp.device))
        const [workFree, targetFree, workStat, targetStat] = await Promise.all([
          fs.statfs(probe),
          fs.statfs(output),
          fs.stat(probe),
          fs.stat(output),
        ])
        const shared = workStat.dev === targetStat.dev ? estimatedWorkBytes : 0
        if (workFree.bavail * workFree.bsize < estimatedWorkBytes)
          issues.push('工作目录剩余空间不足以复制最大单话')
        if (targetFree.bavail * targetFree.bsize < estimatedOutputBytes + shared)
          issues.push('整理目录剩余空间不足以写入章包')
      } finally {
        await fs.rm(probe, { recursive: true, force: true })
      }
    }

    const ready = !issues.length && chapters.every((row) => !row.issues.length)
    if (ready) {
      if (html) await writeDraftFile(catalogHtmlFile(cache), html)
      await writeJson(path.join(cache, 'plan.json'), {
        source,
        target,
        work,
        pathId: scanPathId,
        book,
        chapters,
        preparation: { reference, covers: scanned.covers, hasCatalogHtml: Boolean(html) },
      } satisfies Plan)
    }
    await setStatus(id, {
      phase: ready ? 'ready' : 'blocked',
      title: book.title,
      target,
      scanOptions,
      scanPathId: scanPathId ?? null,
      localSources,
      issues,
      historyCandidateCount: scanned.covers.length,
      estimatedOutputBytes,
      estimatedWorkBytes,
      chapters: summarizeChapters(chapters),
    })
  } catch (error) {
    await setStatus(id, { phase: 'blocked', issues: [(error as Error).message] })
  }
  await fs.unlink(requestFile).catch(missing)
}

export async function topToonJobName(id: string) {
  const { target } = await readJson<Plan>(path.join(draftDir(id), 'plan.json'))
  return `toptoon_import_${createHash('sha256')
    .update(process.platform === 'win32' ? target.toLowerCase() : target)
    .digest('hex')}`
}

export function enqueueToptoonScan(id: string) {
  return addTask({
    taskName: scanJobName(id),
    command: 'taskToptoonScan',
    args: { id },
    timeout: 7200000,
  })
}

async function scheduleToptoonScan(id: string) {
  if (await readScanStatus(id)) return
  try {
    if (!(await enqueueToptoonScan(id)) && !(await pathJobExists(scanJobName(id))))
      throw new Error('扫描任务未能加入队列，请重试入库')
  } catch (error) {
    await setScanStatus(id, { phase: 'failed', issue: (error as Error).message })
  }
}

async function assertPublishedTarget(
  plan: Plan,
  id: string,
  info?: Awaited<ReturnType<typeof fs.lstat>>
) {
  if (!info?.isDirectory() || (await fs.realpath(plan.target)) !== plan.target)
    throw new Error('发布目录不存在或已被其他文件或链接占用')
  const marker = await readOptionalJson(path.join(plan.target, '.smanga', 'toptoon-import.json'))
  if (marker?.id !== id) throw new Error('发布目录与本次整理任务不匹配')
}

export async function organizeToptoon(id: string) {
  const cache = draftDir(id)
  const plan = await readJson<Plan>(path.join(cache, 'plan.json'))
  let status = await readJson<Status>(path.join(cache, 'status.json'))
  if (status.phase === 'done') {
    if (status.scanPathId) await scheduleToptoonScan(id)
    return
  }
  const update = async (changes: Partial<Status>) => {
    status = { ...status, ...changes }
    await setStatus(id, status)
  }
  let published = status.phase === 'published'
  try {
    const output = path.dirname(plan.target)
    if ((await directory(output)) !== output) throw new Error('整理目录已变化，请重新预检')
    const targetInfo = await fs.lstat(plan.target).catch(missing)
    if (targetInfo || published) {
      await assertPublishedTarget(plan, id, targetInfo)
      published = true
    } else {
      const pendingAppendices = plan.chapters.filter((row) => row.appendixUrl && !row.pages.length)
      await update({
        phase: 'organizing',
        stage: pendingAppendices.length ? 'appendix' : plan.preparation ? 'decoding' : 'packing',
        completed: undefined,
        issues: [],
        chapters: summarizeChapters(plan.chapters),
      })
      for (const row of plan.chapters) for (const page of row.pages) await assertUnchanged(page)
      let book = plan.book
      let assets = plan.assets ?? []
      if (plan.preparation) {
        for (const row of pendingAppendices) {
          try {
            row.pages = await appendixPages(row.appendixUrl!, cache)
            row.expected ??= row.pages.length
            row.issues.push(...inspectPages(row.pages, row.expected))
          } catch (error) {
            row.issues.push((error as Error).message)
          }
        }
        if (pendingAppendices.some((row) => row.issues.length))
          throw new Error('後記下载或页数校验未通过')
        await update({ stage: 'decoding', chapters: summarizeChapters(plan.chapters) })
        await pooled(plan.chapters, async (row) => {
          row.issues.push(...(await inspectPageImages(row.pages)))
        })
        if (plan.chapters.some((row) => row.issues.length)) throw new Error('正文图片解码未通过')

        await update({ stage: 'artwork' })
        const prepared = await prepareArtwork(cache, plan, plan.preparation)
        await update({ historyCount: prepared.historyCount, issues: prepared.issues })
        if (prepared.issues.length || plan.chapters.some((row) => row.issues.length)) {
          throw new Error('必需的作品或章节封面未准备齐全')
        }
        book = prepared.book
        assets = prepared.assets
      }
      await update({ stage: 'packing', completed: 0 })
      const legacyArtwork = !plan.preparation
      for (const name of assets) {
        const file = await fs.lstat(cachedAsset(cache, name, legacyArtwork)).catch(missing)
        if (!file?.isFile() || !file.size) throw new Error(`整理素材缓存不可用：${name}`)
      }
      const work = await workDirectory(plan.work)
      try {
        const staging = await workDirectory(path.join(output, '.smanga'))
        try {
          await fs.mkdir(path.join(staging, '.smanga'))
          for (const [index, chapter] of plan.chapters.entries()) {
            await packChapter(
              chapter.pages,
              path.join(staging, `${chapter.name}.zip`),
              work,
              plan.source
            )
            await update({ completed: index + 1 })
          }
          for (const asset of assets)
            await fs.copyFile(cachedAsset(cache, asset, legacyArtwork), path.join(staging, asset))
          const {
            id: sourceId,
            assets: _assets,
            cover: _cover,
            chapters: _chapters,
            ...fields
          } = book
          await writeJson(path.join(staging, '.smanga', 'meta.json'), {
            ...fields,
            sourceId,
            website: 'toptoon',
            chapters: plan.chapters.map((row) => ({
              name: row.name,
              displayTitle: row.title,
              pubDate: row.pubDate,
              sourceId: row.id,
            })),
          })
          for (const row of plan.chapters) for (const page of row.pages) await assertUnchanged(page)
          await writeJson(path.join(staging, '.smanga', 'toptoon-import.json'), { id })
          await publishStaging(staging, plan.target)
          published = true
        } finally {
          await fs.rm(staging, { recursive: true, force: true })
        }
      } finally {
        await fs.rm(work, { recursive: true, force: true })
      }
    }
    await update({
      phase: 'done',
      stage: undefined,
      scanPathId: plan.pathId ?? null,
      completed: plan.chapters.length,
      issues: [],
    })
    await Promise.all(
      [false, true].map((legacy) =>
        fs.rm(cachedAsset(cache, '', legacy), { recursive: true, force: true }).catch(() => {})
      )
    )
    const downloaded = (await fs.readdir(cache).catch(() => [])).filter((file) =>
      /^appendix-\d+\.jpg$/.test(file)
    )
    await Promise.all(
      [...downloaded.map((file) => path.join(cache, file)), catalogHtmlFile(cache)].map((file) =>
        fs.unlink(file).catch(() => {})
      )
    )
  } catch (error) {
    await update({
      phase: published ? 'published' : 'failed',
      ...(published ? {} : { chapters: summarizeChapters(plan.chapters) }),
      issues: [...(status.issues ?? []), (error as Error).message],
    })
    throw error
  }
  if (plan.pathId) await scheduleToptoonScan(id)
}

export async function scanToptoon(id: string) {
  const plan = await readJson<Plan>(path.join(draftDir(id), 'plan.json'))
  if (!plan.pathId) throw new Error('此整理任务未启用扫描入库')
  if ((await readScanStatus(id))?.phase === 'done') return
  await setScanStatus(id, { phase: 'scanning' })
  try {
    await assertPublishedTarget(plan, id, await fs.lstat(plan.target).catch(missing))
    const { context, root, parent, record } = await targetDirectory(plan.pathId)
    const relative = path.relative(root, plan.target)
    if (!relative || !isWithinLibraryDirectory(root, plan.target))
      throw new Error('整理目录已超出对应的媒体库路径')
    const mangaDirectory = path.join(parent, relative)
    const mangaPath = context.toStored(mangaDirectory)
    const engine = resolveScanEngine()
    const scanInput = mangaScanInput(
      parent,
      record,
      record.media,
      engine,
      get_config().scan?.ignoreHiddenFiles === 1
    )
    const discovery = new ScanDiscoveryService().discoverPath({
      ...scanInput,
      mangaTarget: mangaDirectory,
    })
    const chapters = discovery.mangas[0]?.chapters ?? []
    const expectedNames = new Set(plan.chapters.map((row) => row.name))
    if (
      !discovery.ok ||
      !discovery.filesystemComplete ||
      chapters.length !== expectedNames.size ||
      chapters.some((row) => row.chapterType !== 'zip' || !expectedNames.has(row.chapterName))
    ) {
      throw new Error(
        '文件已发布，目标路径的扫描配置无法识别所有章包，请检查漫画和章节层级后重试入库'
      )
    }
    const { default: ScanMangaJob } = await import('./scan_manga_job.js')
    await new ScanMangaJob({
      pathId: plan.pathId,
      pathInfo: record,
      mediaRecord: record.media,
      mangaName: plan.book.title,
      mangaPath,
      parentPath: context.toStored(path.dirname(mangaDirectory)),
      isCloudMedia: false,
      forceChapterScan: true,
      chapters: chapters.map((row) => ({ ...row, chapterPath: context.toStored(row.chapterPath) })),
    }).run()
    const manga = await prisma.manga.findFirst({
      where: { pathId: plan.pathId, mangaPath, deleteFlag: 0 },
    })
    if (
      !manga ||
      (await prisma.chapter.count({ where: { mangaId: manga.mangaId, deleteFlag: 0 } })) !==
        plan.chapters.length
    )
      throw new Error('正式文件已发布，入库章节数与整理计划不一致')
    await setScanStatus(id, { phase: 'done' })
  } catch (error) {
    await setScanStatus(id, { phase: 'failed', issue: (error as Error).message })
    throw error
  }
}
