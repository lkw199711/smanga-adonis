import axios from 'axios'

const origin = 'https://www.toptoon.net'
const pageHosts = new Set(['www.toptoon.net', 'toptoon.net'])
const imageHosts = new Set([
  ...pageHosts,
  'tw-contents-image.toptoon.net',
  'contents-image.toptoon.net',
])

export type ToptoonChapter = {
  id: string
  order: number
  title: string
  pubDate: string
  images: string[]
  readingUrl?: string
  free?: boolean
}

export type ToptoonCatalog = {
  id?: string
  title: string
  author?: string
  describe?: string
  star?: string
  publishDate?: string
  tags: string[]
  cover?: string
  assets: { name: string; url: string }[]
  character: { name: string; description: string; file?: string }[]
  chapters: ToptoonChapter[]
}

function decode(value: string) {
  const named: Record<string, string> = {
    amp: '&',
    lt: '<',
    gt: '>',
    quot: '"',
    apos: "'",
    nbsp: ' ',
  }
  return value.replace(/&(#x[\da-f]+|#\d+|\w+);/gi, (entity, name: string) => {
    if (!name.startsWith('#')) return named[name.toLowerCase()] ?? entity
    const code = /^#x/i.test(name) ? parseInt(name.slice(2), 16) : Number(name.slice(1))
    return code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : entity
  })
}

function text(html = '') {
  return decode(html.replace(/<[^>]*>/g, ''))
    .replace(/\s+/g, ' ')
    .trim()
}

function attr(tag: string, key: string) {
  const match = tag.match(
    new RegExp(`(?:^|\\s)${key}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s>]+))`, 'i')
  )
  return decode(match?.[1] ?? match?.[2] ?? match?.[3] ?? '')
}

function block(markup: string, key: string) {
  const match = markup.match(
    new RegExp(
      `<([a-z][\\w-]*)[^>]*\\bclass=['"][^'"]*\\b${key}\\b[^'"]*['"][^>]*>([\\s\\S]*?)<\\/\\1\\s*>`,
      'i'
    )
  )
  return match?.[2] ?? ''
}

export function topToonUrl(input: string, kind: 'catalog' | 'reader' | 'image') {
  const url = new URL(input, origin)
  const allowed = kind === 'image' ? imageHosts : pageHosts
  if (
    url.protocol !== 'https:' ||
    url.username ||
    url.password ||
    url.port ||
    !allowed.has(url.hostname)
  ) {
    throw new Error('顶通地址必须使用官方 HTTPS 域名')
  }
  if (kind === 'catalog' && !/^\/comic\/epList\/\d+\/?$/i.test(url.pathname))
    throw new Error('请输入顶通作品目录页链接')
  if (kind === 'reader' && !/^\/comic\/epView\/\d+\/\d+\/?$/i.test(url.pathname))
    throw new Error('顶通阅读页地址无效')
  return url
}

export async function fetchToptoon(input: string, kind: 'catalog' | 'reader' | 'image') {
  const url = topToonUrl(input, kind)
  const cookie = pageHosts.has(url.hostname) ? process.env.TOPTOON_COOKIE : undefined
  if (kind === 'reader' && !cookie) throw new Error('下载免费後記需要配置 TOPTOON_COOKIE')
  try {
    const { data } = await axios.get<ArrayBuffer>(url.href, {
      responseType: 'arraybuffer',
      maxRedirects: 0,
      timeout: 15000,
      maxContentLength: kind === 'image' ? 24 * 1024 ** 2 : 2 * 1024 ** 2,
      headers: { Referer: `${origin}/`, ...(cookie ? { Cookie: cookie } : {}) },
    })
    return Buffer.from(data)
  } catch {
    throw new Error(
      kind === 'reader'
        ? '无法读取顶通免费阅读页，请检查会话或导入本地章包'
        : '无法读取顶通官方页面或图片'
    )
  }
}

export function chapterKey(title: string) {
  const normalized = title
    .normalize('NFKC')
    .trim()
    .replace(/[话畫]/g, '話')
  const number = normalized.match(/^(?:第\s*)?(\d+)(?:\s*[話章]|\s*$)/)
  if (number) return String(Number(number[1]))
  if (/^(後記|后记)/.test(normalized)) return '後記'
  return normalized.toLowerCase().replace(/\s/g, '')
}

export function parseToptoonCatalog(html: string): ToptoonCatalog {
  const meta = (key: string) =>
    [...html.matchAll(/<meta\b[^>]*>/gi)]
      .map(([tag]) => tag)
      .find((tag) => attr(tag, 'property') === key)
  const property = (key: string) => attr(meta(key) || '', 'content')
  const title = property('og:title')
    .replace(/\s*[-|]\s*TOPTOON\b.*$/i, '')
    .trim()
  const chapters = [
    ...html.matchAll(/(<li\b[^>]*\bdata-episode_idx\s*=[^>]*>)([\s\S]*?)<\/li\s*>/gi),
  ]
    .map(([, tag, item]) => {
      const id = attr(tag, 'data-episode_idx')
      const order = Number(attr(tag, 'data-order'))
      const name = text(block(item, 'title'))
      const href = attr(item.match(/<a\b[^>]*>/i)?.[0] || '', 'href')
      if (!/^\d+$/.test(id) || !name || !Number.isSafeInteger(order) || order < 1)
        throw new Error('顶通目录含无法识别的章节')
      const images = [...item.matchAll(/<[^>]+\bdata-src\s*=[^>]*>/gi)]
        .map(([image]) => attr(image, 'data-src'))
        .filter(Boolean)
      return {
        id,
        order,
        title: [name, text(block(item, 'subTitle'))].filter(Boolean).join(' '),
        pubDate: text(block(item, 'pubDate')),
        images,
        readingUrl: href ? topToonUrl(href, 'reader').href : undefined,
        free: /class\s*=\s*['"][^'"]*\bbtn\s+free\b/i.test(item),
      }
    })
    .sort((left, right) => left.order - right.order)
  if (
    !title ||
    !chapters.length ||
    new Set(chapters.map((row) => row.id)).size !== chapters.length
  ) {
    throw new Error('无法完整识别顶通作品目录，请保存目录页 HTML 后重试')
  }

  const hasMore = /<a\b[^>]*\brel=['"]next['"][^>]*>/i.test(html)
  if (hasMore) throw new Error('顶通目录仍有分页，请导入包含全部章节的 HTML')
  const id = chapters[0].readingUrl?.match(/\/epView\/(\d+)\//i)?.[1]
  if (id && chapters.some((row) => row.readingUrl && !row.readingUrl.includes(`/epView/${id}/`)))
    throw new Error('目录混入了其他作品的章节')
  const author = text(html.match(/作家\s*[:：]\s*([^<]+)/i)?.[1])
  const star = text(html.match(/iconStar['"]\s*>\s*<\/span>\s*([\d.]+)/i)?.[1])
  const tags = [...block(html, 'hashTag').matchAll(/#([^<>#]+)/g)]
    .map(([, tag]) => text(tag))
    .filter(Boolean)
  const imgs = (part: string) =>
    [...part.matchAll(/<img\b[^>]*>/gi)]
      .map(([tag]) => attr(tag, 'data-src') || attr(tag, 'src'))
      .filter((url) => /^https:\/\/|^\/\//.test(url))
  const numbered = (name: string, urls: string[]) =>
    urls.map((url, index) => ({ name: `${name}${String(index).padStart(2, '0')}.jpg`, url }))
  const banner =
    html.match(
      /<div\b[^>]*class=['"]comicThumb_wp['"][^>]*>([\s\S]*?)(?=<div\b[^>]*class=['"]comicInfo)/i
    )?.[1] ?? ''
  const section = (key: string) =>
    html.match(
      new RegExp(`<section\\b[^>]*data-type=['"]${key}['"][^>]*>([\\s\\S]*?)<\\/section>`, 'i')
    )?.[1] ?? ''
  const previews = section('scenesteal')
  const characters = section('character')
  const characterNames = [...characters.matchAll(/class=['"]characterName['"][^>]*>([^<]+)/gi)]
  const descriptions = [...characters.matchAll(/class=['"]characterDescription['"][^>]*>([^<]+)/gi)]
  const characterImages = imgs(characters)
  const character = characterNames.map(([, name], index) => ({
    name: text(name),
    description: text(descriptions[index]?.[1]),
    file: characterImages[index] ? `character-${index + 1}.jpg` : undefined,
  }))
  return {
    id,
    title,
    author,
    star,
    describe: property('og:description'),
    tags: [...new Set(tags)],
    publishDate: chapters[0].pubDate,
    cover: property('og:image'),
    character,
    chapters,
    assets: [
      ...numbered('banner', [...new Set(imgs(banner))]),
      ...numbered('thumbnail', imgs(previews)),
      ...character.flatMap((item, index) =>
        item.file ? [{ name: item.file, url: characterImages[index] }] : []
      ),
    ],
  }
}

export function parseToptoonReader(html: string) {
  return [...html.matchAll(/<[^>]+\bclass=['"][^'"]*\bcImg\b[^'"]*['"][^>]*>\s*(<img\b[^>]*>)/gi)]
    .map(([, tag]) => attr(tag, 'data-src') || attr(tag, 'src'))
    .filter(Boolean)
}
