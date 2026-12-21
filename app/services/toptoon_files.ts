import fs from 'node:fs/promises'
import { constants } from 'node:fs'
import path from 'node:path'
import { createRequire } from 'node:module'
import { createHash, randomUUID } from 'node:crypto'
import sharp from 'sharp'
import { chapterKey } from './toptoon_source.js'

type ZipEntry = {
  entryName: string
  getData(): Buffer
}
type Zip = {
  getEntries(): ZipEntry[]
  addFile(name: string, buffer: Buffer): void
  writeZip(file: string): void
}
const require = createRequire(import.meta.url)
const AdmZip = require('adm-zip') as new (file?: string) => Zip
const unzipper = require('unzipper') as {
  Open: {
    file(
      file: string,
      options: { tailSize: number }
    ): Promise<{
      files: { path: string; type: string; uncompressedSize: number }[]
    }>
  }
}
const imageName = /\.(?:jpe?g|png|webp|gif|avif|tiff?)$/i
const downloadCoverName = /^cover\.(jpe?g|png|webp)$/i
const maxImage = 24 * 1024 ** 2
const windowsLinkUnavailable = new Set([
  'EXDEV',
  'ENOTSUP',
  'EOPNOTSUPP',
  'ENOSYS',
  'EPERM',
  'EACCES',
  'EMLINK',
  'EINVAL',
  'UNKNOWN',
])

type FileStamp = { size: number; mtime: number; device: number; inode: number }
export type Page = {
  file: string
  number: number
  extension: string
  entry?: string
  bytes?: number
  stamp: FileStamp
}
export type LocalChapter = { pages: Page[]; expected?: number; issues: string[]; sources: string[] }

export async function readOptionalJson(file: string) {
  const stat = await fs.lstat(file).catch(missing)
  if (!stat) return undefined
  if (!stat.isFile() || stat.size > 2 * 1024 ** 2)
    throw new Error(`元数据文件类型或大小无效：${file}`)
  return JSON.parse(await fs.readFile(file, 'utf8'))
}

export function missing(error: NodeJS.ErrnoException) {
  if (error.code !== 'ENOENT') throw error
  return undefined
}

export function fileTitle(value: string) {
  const name = value
    .normalize('NFC')
    .replace(/[<>:"/\\|?*\x00-\x1f]/g, '_')
    .trim()
    .replace(/[. ]+$/g, '')
  const truncated = [...name]
    .reduce(
      (result, char) => (Buffer.byteLength(result + char) <= 210 ? result + char : result),
      ''
    )
    .trim()
    .replace(/[. ]+$/g, '')
  if (!truncated || truncated.startsWith('.')) throw new Error(`无效的文件名：${value}`)
  return /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(truncated)
    ? `_${truncated}`
    : truncated
}

async function stamp(file: string): Promise<FileStamp> {
  const stat = await fs.lstat(file)
  if (!stat.isFile() || !stat.size) throw new Error(`文件为空或不是普通文件：${file}`)
  return { size: stat.size, mtime: stat.mtimeMs, device: stat.dev, inode: stat.ino }
}

export async function assertUnchanged(page: Page) {
  const current = await stamp(page.file)
  const prior = page.stamp
  if (
    current.size !== prior.size ||
    current.mtime !== prior.mtime ||
    current.device !== prior.device ||
    current.inode !== prior.inode
  ) {
    throw new Error(`预检后源文件发生变化，请重新预检：${page.file}`)
  }
}

function newChapter(): LocalChapter {
  return { pages: [], issues: [], sources: [] }
}

export async function zipPages(file: string): Promise<Page[]> {
  const signature = await stamp(file)
  const { files } = await unzipper.Open.file(file, { tailSize: 65557 })
  return files
    .filter((entry) => entry.type === 'File' && imageName.test(entry.path))
    .filter((entry) => !/(?:^|\/)(?:__MACOSX\/|\.\w|cover\.|folder\.)/i.test(entry.path))
    .map((entry) => {
      const name = path.posix.basename(entry.path)
      const number = name.match(/^(\d+)(?=\.)/)
      if (!number || entry.uncompressedSize < 1 || entry.uncompressedSize > maxImage)
        throw new Error(`章包包含无法识别的页图：${file} / ${name}`)
      return {
        file,
        stamp: signature,
        number: Number(number[1]),
        extension: path.extname(name).toLowerCase(),
        entry: entry.path,
        bytes: entry.uncompressedSize,
      }
    })
}

export async function readPage(page: Page, archive?: Zip) {
  if (!page.entry && page.stamp.size > maxImage) throw new Error('页图超过大小限制')
  const data = page.entry
    ? (archive ?? new AdmZip(page.file))
        .getEntries()
        .find((item) => item.entryName === page.entry)
        ?.getData()
    : await fs.readFile(page.file)
  if (!data?.length || data.length > maxImage) throw new Error('页图为空或超过大小限制')
  return data
}

type DownloadMetadata = {
  chapters?: { name: string; imageCount?: number; imageNum?: number }[]
  archiveChapters?: { name: string; imageCount?: number }[]
}

export async function inventoryToptoon(source: string) {
  const chapters = new Map<string, LocalChapter>()
  const unclassified: string[] = []
  const covers: { file: string; order: number }[] = []
  const foldersWithoutCover = new Set<string>()
  const sourceMeta = path.join(source, '.smanga')
  const metadata: DownloadMetadata =
    (await fs
      .lstat(sourceMeta)
      .then(
        (info) =>
          info.isDirectory() ? readOptionalJson(path.join(sourceMeta, 'meta.json')) : undefined,
        missing
      )) ?? {}
  const groupCounts = new Map(
    (metadata.chapters ?? []).map((row) => [row.name, row.imageCount ?? row.imageNum])
  )
  const chapterCounts = new Map(
    (metadata.archiveChapters ?? [])
      .filter((row) => Number.isSafeInteger(row.imageCount) && row.imageCount! > 0)
      .map((row) => [chapterKey(row.name), row.imageCount])
  )
  const top = (await fs.readdir(source, { withFileTypes: true })).sort((a, b) =>
    a.name.localeCompare(b.name, 'zh-Hant', { numeric: true })
  )
  const entryFor = (key: string, group: string) => {
    const local = chapters.get(key) ?? newChapter()
    if (!local.sources.includes(group)) local.sources.push(group)
    chapters.set(key, local)
    return local
  }
  for (const entry of top) {
    if (entry.name.startsWith('.') || /\.downloading$/.test(entry.name)) continue
    const file = path.join(source, entry.name)
    if (entry.isFile() && /\.(zip|cbz)$/i.test(entry.name)) {
      const local = entryFor(chapterKey(path.parse(entry.name).name), entry.name)
      try {
        local.pages.push(...(await zipPages(file)))
      } catch (error) {
        local.issues.push(String((error as Error).message))
      }
      continue
    }
    if (!entry.isDirectory()) continue
    const files = (await fs.readdir(file, { withFileTypes: true })).filter(
      (child) => child.isFile() && imageName.test(child.name)
    )
    const range = entry.name.normalize('NFKC').match(/(\d+)(?:\s*[-~～—至到]\s*(\d+))?\s*[話话章]/)
    const folderKey = range && !range[2] ? String(Number(range[1])) : chapterKey(entry.name)
    const matched = new Set<string>()
    const missingFromGroup = groupCounts.get(entry.name)
    let coverCount = 0
    for (const child of files) {
      const image = path.join(file, child.name)
      if (downloadCoverName.test(child.name)) {
        const stat = await fs.lstat(image).catch(missing)
        if (stat?.isFile() && stat.size > 0) {
          coverCount++
          covers.push({
            file: image,
            order: Number(range?.[1] ?? folderKey) || Number.MAX_SAFE_INTEGER,
          })
        }
        continue
      }
      const name = path.parse(child.name)
      const packed = name.name.normalize('NFKC').match(/^(\d+)_(\d+)(?:_|$)/)
      // Gentleman 整理后的数字章节目录和手工单话目录使用纯数字页名。
      const plain = range?.[2] ? null : name.name.match(/^(\d+)$/)
      if (!packed && !plain) {
        unclassified.push(path.relative(source, image))
        continue
      }
      const key = packed ? String(Number(packed[1])) : folderKey
      const number = Number(packed?.[2] ?? plain?.[1])
      const local = entryFor(key, entry.name)
      matched.add(key)
      if (range?.[2] && (Number(key) < Number(range[1]) || Number(key) > Number(range[2])))
        local.issues.push(`页图话号超出来源目录范围：${child.name}`)
      try {
        local.pages.push({
          file: image,
          number,
          extension: name.ext.toLowerCase(),
          stamp: await stamp(image),
        })
      } catch (error) {
        local.issues.push((error as Error).message)
      }
    }
    if (!coverCount) foldersWithoutCover.add(entry.name)
    if (range?.[2]) {
      for (
        let number = Number(range[1]);
        number <= Number(range[2]) && number - Number(range[1]) < 1000;
        number++
      ) {
        if (!matched.has(String(number)))
          entryFor(String(number), entry.name).issues.push(`分组 ${entry.name} 缺少第 ${number} 话`)
      }
    }
    if (Number.isSafeInteger(missingFromGroup) && missingFromGroup! > 0) {
      const pageFileCount = files.filter((child) => !downloadCoverName.test(child.name)).length
      const allAssigned =
        pageFileCount ===
        [...matched].reduce(
          (count, key) =>
            count +
            chapters.get(key)!.pages.filter((page) => path.dirname(page.file) === file).length,
          0
        )
      for (const key of matched) {
        const local = chapters.get(key)!
        if (pageFileCount + coverCount !== missingFromGroup)
          local.issues.push(
            `分组 ${entry.name} 预期 ${missingFromGroup} 张图片，实际 ${pageFileCount + coverCount} 张`
          )
        else if (allAssigned && local.sources.length === 1) local.expected = local.pages.length
      }
    }
  }
  for (const [key, local] of chapters) {
    local.pages.sort((a, b) => a.number - b.number)
    local.expected =
      chapterCounts.get(key) ?? (local.sources.length === 1 ? local.expected : undefined)
  }
  return {
    chapters,
    covers: covers.sort((left, right) => left.order - right.order).map((cover) => cover.file),
    foldersWithoutCover,
    unclassified,
  }
}

export function inspectPages(pages: Page[], expected?: number, foldersWithoutCover: string[] = []) {
  const issues: string[] = []
  if (!pages.length) return ['缺少正文']
  if (expected === undefined) {
    for (const folder of foldersWithoutCover) {
      issues.push(`下载分组 ${folder} 缺少可用的 cover.jpg，可能尚未下载完整`)
    }
  } else if (pages.length !== expected) {
    issues.push(`预期 ${expected} 页，实际 ${pages.length} 页`)
  }
  const start = pages[0].number === 0 ? 0 : 1
  const found = new Set(pages.map((page) => page.number))
  if (found.size !== pages.length) issues.push('存在重复页号')
  const end = Math.min(Math.max(pages.at(-1)!.number, start + (expected ?? 0) - 1), 10000)
  const missingPages = Array.from({ length: end - start + 1 }, (_, index) => start + index).filter(
    (number) => !found.has(number)
  )
  if (missingPages.length)
    issues.push(
      `缺页：${missingPages.slice(0, 30).join('、')}${missingPages.length > 30 ? '…' : ''}`
    )
  if (pages.at(-1)!.number > 10000) issues.push('页号超出可验证范围')
  return issues
}

export async function inspectPageImages(pages: Page[]) {
  const issues: string[] = []
  const archives = new Map<string, Zip>()
  for (const page of pages) {
    try {
      if (page.entry && !archives.has(page.file)) archives.set(page.file, new AdmZip(page.file))
      const data = await readPage(page, archives.get(page.file))
      const image = sharp(data, { failOn: 'error' })
      await image.stats()
    } catch {
      issues.push(`第 ${page.number} 页图片损坏或不可读取`)
    }
  }
  return issues
}

export async function makeJpeg(image: Buffer) {
  const input = sharp(image, { failOn: 'error' })
  await input.stats()
  return (await input.metadata()).format === 'jpeg' ? image : input.jpeg({ quality: 95 }).toBuffer()
}

export async function workDirectory(root: string) {
  const parent = path.dirname(root)
  const existing = await fs.realpath(parent).catch(missing)
  if (
    existing
      ? path.resolve(existing) !== parent
      : path.resolve(await fs.realpath(path.dirname(parent))) !== path.dirname(parent)
  ) {
    throw new Error('工作目录不能经过符号链接')
  }
  await fs.mkdir(root, { recursive: true })
  if (path.resolve(await fs.realpath(root)) !== path.resolve(root))
    throw new Error('工作目录不能经过符号链接')
  return fs.mkdtemp(path.join(root, 'toptoon-'))
}

export async function linkForWork(file: string, target: string): Promise<boolean> {
  if (process.platform !== 'linux' && process.platform !== 'win32') return false
  try {
    await fs.link(file, target)
    return true
  } catch (error) {
    const { code } = error as NodeJS.ErrnoException
    if (process.platform !== 'win32' || !code || !windowsLinkUnavailable.has(code)) throw error
    return false
  }
}

export async function copyForWork(file: string, target: string, fromSource = true) {
  if (fromSource && (await linkForWork(file, target))) return
  await fs.copyFile(file, target, constants.COPYFILE_EXCL)
}

export async function packChapter(pages: Page[], target: string, work: string, source: string) {
  const copies = new Map<string, string>()
  const archives = new Map<string, Zip>()
  const zip = new AdmZip()
  const width = Math.max(2, String(pages.length).length)
  try {
    for (const [index, page] of pages.entries()) {
      await assertUnchanged(page)
      let file = copies.get(page.file)
      if (!file) {
        file = path.join(work, randomUUID())
        const relative = path.relative(source, page.file)
        await copyForWork(
          page.file,
          file,
          !path.isAbsolute(relative) && !relative.startsWith(`..${path.sep}`)
        )
        copies.set(page.file, file)
        if (page.entry) archives.set(file, new AdmZip(file))
      }
      zip.addFile(
        `${String(index + 1).padStart(width, '0')}${page.extension}`,
        await readPage({ ...page, file }, archives.get(file))
      )
    }
    zip.writeZip(target)
    if (new AdmZip(target).getEntries().length !== pages.length)
      throw new Error('新章包的页数校验失败')
  } finally {
    await Promise.all([...copies.values()].map((file) => fs.unlink(file)))
  }
}

export async function archiveHistory(candidates: string[], directory: string, main: Buffer) {
  const digest = (buffer: Buffer) => createHash('sha256').update(buffer).digest('hex')
  const seen = new Set([digest(main)])
  let count = 0
  for (const file of candidates) {
    const source = await fs.readFile(file)
    const jpeg = await makeJpeg(source)
    const hash = digest(jpeg)
    if (seen.has(hash)) continue
    seen.add(hash)
    await fs.writeFile(path.join(directory, `cover${count++}.jpg`), jpeg)
  }
  return count
}
