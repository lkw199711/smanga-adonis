import fs from 'node:fs/promises'
import path from 'node:path'
import { createHash, randomUUID } from 'node:crypto'
import prisma from '#start/prisma'
import { get_config, path_cache } from '#utils/index'
import { LibraryPathContext, isWithinLibraryDirectory } from '#services/library_path_service'
import ScanDiscoveryService from './scan/scan_discovery_service.js'
import { mangaScanInput } from './scan/scan_incremental_service.js'
import { parseMetadataProfileConfig, resolveScanEngine } from './scan/scan_config_service.js'
import { normalizeMetadataProfile } from './scan/scan_template_service.js'
import {
  fetchToptoon,
  parseToptoonCatalog,
  parseToptoonReader,
  chapterKey,
  type ToptoonCatalog,
} from './toptoon_source.js'
import {
  archiveHistory,
  assertUnchanged,
  copyForWork,
  fileTitle,
  inspectPages,
  inventoryToptoon,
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
  pathId: number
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
}
type Plan = {
  source: string
  target: string
  work: string
  pathId: number
  book: ToptoonCatalog
  chapters: ChapterPlan[]
  assets: string[]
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
  title?: string
  target?: string
  localSources?: string[]
  chapters?: {
    id: string
    title: string
    expected?: number
    count: number
    sources: string[]
    issues: string[]
  }[]
  issues?: string[]
  historyCount?: number
  estimatedOutputBytes?: number
  estimatedWorkBytes?: number
  completed?: number
}

export async function topToonTargets() {
  const paths = await prisma.path.findMany({
    where: { deleteFlag: 0, media: { deleteFlag: 0, isCloudMedia: 0, mediaType: { not: 1 } } },
    include: { media: true, storageRoot: true },
    orderBy: { pathId: 'asc' },
  })
  return paths.flatMap((record) => {
    try {
      return [
        {
          id: record.pathId,
          label: `${record.media.mediaName} · ${new LibraryPathContext(record).resolve(record.pathContent)}`,
        },
      ]
    } catch {
      return []
    }
  })
}

async function targetDirectory(pathId: number) {
  const record = await prisma.path.findFirst({
    where: {
      pathId,
      deleteFlag: 0,
      media: { deleteFlag: 0, isCloudMedia: 0, mediaType: { not: 1 } },
    },
    include: { storageRoot: true, media: true },
  })
  if (!record) throw new Error('请选择可写的本地连载媒体库目录')
  const metadata = parseMetadataProfileConfig(
    record.metadataProfileConfig,
    normalizeMetadataProfile(record.metadataProfileKey)
  )
  if (!metadata.sources.includes('smanga'))
    throw new Error('目标路径的元数据识别需要启用 Smanga 元数据')
  const context = new LibraryPathContext(record)
  const configured = context.scanDirectory(record.pathContent)
  return { context, root: await directory(configured), parent: configured, record }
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

async function writeJson(file: string, value: unknown) {
  const temporary = `${file}.${randomUUID()}.tmp`
  try {
    await fs.writeFile(temporary, JSON.stringify(value), { flag: 'wx' })
    await fs.rename(temporary, file)
  } finally {
    await fs.unlink(temporary).catch(missing)
  }
}

async function readJson<T>(file: string): Promise<T> {
  return JSON.parse(await fs.readFile(file, 'utf8'))
}

const setStatus = (id: string, status: Status) =>
  writeJson(path.join(draftDir(id), 'status.json'), status)
const cachedAsset = (cache: string, name: string) => path.join(cache, 'artwork', name)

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
  return readJson<Status>(path.join(draftDir(id), 'status.json'))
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

async function pooled<T>(items: T[], operation: (item: T) => Promise<void>) {
  let next = 0
  await Promise.all(
    Array.from({ length: Math.min(4, items.length) }, async () => {
      while (next < items.length) await operation(items[next++])
    })
  )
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
    const referenceMetaPath = reference ? path.join(reference, '.smanga') : undefined
    if (
      referenceMetaPath &&
      (await fs.realpath(referenceMetaPath).catch(missing)) !== referenceMetaPath
    )
      throw new Error('对照目录缺少本地 .smanga 元数据目录')
    const referenceMeta = referenceMetaPath
      ? (await readOptionalJson(path.join(referenceMetaPath, 'info.json'))) ??
        (await readOptionalJson(path.join(referenceMetaPath, 'meta.json')))
      : undefined
    const html =
      input.html || (input.url ? (await fetchToptoon(input.url, 'catalog')).toString('utf8') : '')
    const book = html ? parseToptoonCatalog(html) : bookFromReference(referenceMeta)
    if (
      referenceMeta?.title &&
      referenceMeta.title.normalize('NFC') !== book.title.normalize('NFC')
    )
      throw new Error('顶通目录和对照目录属于不同作品')
    const configured = await targetDirectory(input.pathId)
    const target = path.join(configured.root, fileTitle(book.title))
    if (isWithinLibraryDirectory(source, target) || isWithinLibraryDirectory(target, source))
      throw new Error('源漫画目录与正式输出目录不能重叠')
    if (await fs.lstat(target).catch(missing)) throw new Error(`目标漫画目录已存在：${target}`)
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
        if (reference && ref && (!row.expected || (key === '後記' && !row.pages.length))) {
          const pages = (await zipPages(path.join(reference, ref))).sort(
            (a, b) => a.number - b.number
          )
          if (!row.expected) row.expected = pages.length
          if (key === '後記' && !row.pages.length) {
            row.pages = pages
            row.sources = [ref]
          }
        }
        if (!row.pages.length && key === '後記' && input.downloadAppendix) {
          if (!chapter.readingUrl || !chapter.free)
            throw new Error('目录未提供可验证的免费後記阅读链接，请导入本地章包')
          row.pages = await appendixPages(chapter.readingUrl, cache)
          row.expected = row.pages.length
        }
      } catch (error) {
        row.issues.push((error as Error).message)
      }
      row.expected ??= input.expectedPages?.[chapter.id]
      chapters.push(row)
    }
    await pooled(chapters, async (row) => {
      row.issues.push(...(await inspectPages(row.pages, row.expected)))
    })
    const assets: string[] = []
    let historyCount: number | undefined
    const estimatedOutputBytes = chapters.reduce(
      (total, row) =>
        total + row.pages.reduce((bytes, page) => bytes + (page.bytes ?? page.stamp.size) + 256, 0),
      0
    )
    const estimatedWorkBytes = Math.max(
      0,
      ...chapters.map((row) =>
        [
          ...new Map(
            row.pages
              .filter(
                (page) =>
                  process.platform !== 'linux' || !isWithinLibraryDirectory(source, page.file)
              )
              .map((page) => [page.file, page.stamp.size])
          ).values(),
        ].reduce((sum, size) => sum + size, 0)
      )
    )
    if (!issues.length && chapters.every((row) => !row.issues.length)) {
      await fs.mkdir(cachedAsset(cache, '.smanga'), { recursive: true })
      const probe = await workDirectory(work)
      try {
        const localPage = chapters
          .flatMap((row) => row.pages)
          .find((page) => isWithinLibraryDirectory(source, page.file))
        if (localPage) await copyForWork(localPage.file, path.join(probe, 'probe'))
        const [workFree, targetFree, workStat, targetStat] = await Promise.all([
          fs.statfs(probe),
          fs.statfs(configured.root),
          fs.stat(probe),
          fs.stat(configured.root),
        ])
        const shared = workStat.dev === targetStat.dev ? estimatedWorkBytes : 0
        if (workFree.bavail * workFree.bsize < estimatedWorkBytes)
          issues.push('工作目录剩余空间不足以复制最大单话')
        if (targetFree.bavail * targetFree.bsize < estimatedOutputBytes + shared)
          issues.push('目标媒体库剩余空间不足以写入章包')
      } finally {
        await fs.rm(probe, { recursive: true, force: true })
      }

      const main = await assetFile(
        referenceMetaPath && path.join(referenceMetaPath, 'cover.jpg'),
        book.cover
      ).catch(() => undefined)
      if (!main) issues.push('漫画官方主封面缺失或不可读取')
      if (main) {
        await fs.writeFile(cachedAsset(cache, '.smanga/cover.jpg'), main)
        assets.push('.smanga/cover.jpg')
        historyCount = await archiveHistory(scanned.covers, cachedAsset(cache, '.smanga'), main)
        for (let index = 0; index < historyCount; index++) assets.push(`.smanga/cover${index}.jpg`)
      }
      await pooled(book.chapters, async (chapter) => {
        const row = chapters.find((item) => item.id === chapter.id)!
        const referenceName = referenceZips.get(chapterKey(chapter.title))
        const base = referenceName ? path.parse(referenceName).name : row.name
        const second = referenceFiles.some((file) => file.isFile() && file.name === `${base}-1.jpg`)
        const count = Math.max(chapter.images.length, second ? 2 : 1)
        for (let index = 0; index < count; index++) {
          const suffix = index ? `-${index}` : ''
          const filename = `${row.name}${suffix}.jpg`
          try {
            const data = await assetFile(
              reference && path.join(reference, `${base}${suffix}.jpg`),
              chapter.images[index]
            )
            await fs.writeFile(cachedAsset(cache, filename), data)
            assets.push(filename)
          } catch {
            row.issues.push(`官网章节封面第 ${index + 1} 张缺失或不可读取`)
          }
        }
      })
      const localAssets = referenceMetaPath
        ? (await fs.readdir(referenceMetaPath, { withFileTypes: true })).filter(
            (entry) => entry.isFile() && /^(?:banner|thumbnail)\d+\.jpg$/i.test(entry.name)
          )
        : []
      const artwork = new Map(book.assets.map((item) => [item.name, item.url]))
      for (const entry of localAssets) if (!artwork.has(entry.name)) artwork.set(entry.name, '')
      for (const character of book.character) {
        const original = referenceMeta?.character?.find((item: any) => item.name === character.name)
        if (!character.file)
          character.file = `character-${book.character.indexOf(character) + 1}.jpg`
        const originalName = original?.file || original?.name || character.name
        const tryName = path.basename(originalName)
        const local =
          referenceMetaPath &&
          path.join(referenceMetaPath, /\.\w+$/.test(tryName) ? tryName : `${tryName}.jpg`)
        try {
          const bytes = await assetFile(local, artwork.get(character.file))
          await fs.writeFile(cachedAsset(cache, `.smanga/${character.file}`), bytes)
          assets.push(`.smanga/${character.file}`)
        } catch {
          character.file = undefined
        }
      }
      await pooled(
        [...artwork].filter(([name]) => /^(?:banner|thumbnail)\d+\.jpg$/.test(name)),
        async ([name, url]) => {
          try {
            await fs.writeFile(
              cachedAsset(cache, `.smanga/${name}`),
              await assetFile(referenceMetaPath && path.join(referenceMetaPath, name), url)
            )
            assets.push(`.smanga/${name}`)
          } catch {
            /* extra artwork may be unavailable without affecting chapter completeness */
          }
        }
      )
    }

    const ready = !issues.length && chapters.every((row) => !row.issues.length)
    if (ready)
      await writeJson(path.join(cache, 'plan.json'), {
        source,
        target,
        work,
        pathId: input.pathId,
        book,
        chapters,
        assets,
      } satisfies Plan)
    await setStatus(id, {
      phase: ready ? 'ready' : 'blocked',
      title: book.title,
      target,
      localSources,
      issues,
      historyCount,
      estimatedOutputBytes,
      estimatedWorkBytes,
      chapters: chapters.map((row) => ({
        id: row.id,
        title: row.title,
        expected: row.expected,
        count: row.pages.length,
        sources: row.sources,
        issues: row.issues,
      })),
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

export async function organizeToptoon(id: string) {
  const cache = draftDir(id)
  const plan = await readJson<Plan>(path.join(cache, 'plan.json'))
  const status = await readJson<Status>(path.join(cache, 'status.json'))
  if (status.phase === 'done') return
  let published = false
  try {
    const configured = await targetDirectory(plan.pathId)
    if (path.dirname(plan.target) !== configured.root)
      throw new Error('媒体库路径已变化，请重新预检')
    const targetInfo = await fs.lstat(plan.target).catch(missing)
    if (targetInfo) {
      if (!targetInfo.isDirectory() || (await fs.realpath(plan.target)) !== plan.target)
        throw new Error('目标已被其他文件或链接占用')
      const marker = await readOptionalJson(
        path.join(plan.target, '.smanga', 'toptoon-import.json')
      )
      if (marker?.id !== id) throw new Error('目标漫画目录已被其他任务占用')
      published = true
    } else {
      await setStatus(id, { ...status, phase: 'organizing', completed: 0, issues: [] })
      for (const row of plan.chapters) for (const page of row.pages) await assertUnchanged(page)
      for (const name of plan.assets) {
        const file = await fs.lstat(cachedAsset(cache, name)).catch(missing)
        if (!file?.isFile() || !file.size) throw new Error(`预检图片已失效，请重新预检：${name}`)
      }
      const work = await workDirectory(plan.work)
      try {
        const staging = await workDirectory(path.join(configured.root, '.smanga'))
        try {
          await fs.mkdir(path.join(staging, '.smanga'))
          for (const [index, chapter] of plan.chapters.entries()) {
            await packChapter(
              chapter.pages,
              path.join(staging, `${chapter.name}.zip`),
              work,
              plan.source
            )
            await setStatus(id, {
              ...status,
              phase: 'organizing',
              completed: index + 1,
              issues: [],
            })
          }
          for (const asset of plan.assets)
            await fs.copyFile(cachedAsset(cache, asset), path.join(staging, asset))
          const {
            id: sourceId,
            assets: _assets,
            cover: _cover,
            chapters: _chapters,
            ...fields
          } = plan.book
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
          if (await fs.lstat(plan.target).catch(missing)) throw new Error('目标漫画目录已存在')
          await fs.rename(staging, plan.target)
          published = true
        } finally {
          await fs.rm(staging, { recursive: true, force: true })
        }
      } finally {
        await fs.rm(work, { recursive: true, force: true })
      }
    }
    await setStatus(id, {
      ...status,
      phase: 'published',
      completed: plan.chapters.length,
      issues: [],
    })
    const { context, parent, record } = configured
    const mangaDirectory = path.join(parent, path.basename(plan.target))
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
      parentPath: record.pathContent,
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
    await setStatus(id, { ...status, phase: 'done', completed: plan.chapters.length, issues: [] })
    await fs.rm(cachedAsset(cache, ''), { recursive: true, force: true }).catch(() => {})
    const downloaded = new Set(
      plan.chapters
        .flatMap((row) => row.pages)
        .map((page) => page.file)
        .filter(
          (file) => path.dirname(file) === cache && /^appendix-\d+\.jpg$/.test(path.basename(file))
        )
    )
    await Promise.all([...downloaded].map((file) => fs.unlink(file).catch(() => {})))
  } catch (error) {
    await setStatus(id, {
      ...status,
      phase: published ? 'published' : 'failed',
      issues: [(error as Error).message],
    })
    throw error
  }
}
