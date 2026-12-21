import axios, { type AxiosProxyConfig } from 'axios'

const origin = 'https://www.toptoon.net'
const pageHosts = new Set(['www.toptoon.net', 'toptoon.net'])
const imageHosts = new Set([
  ...pageHosts,
  'tw-contents-image.toptoon.net',
  'contents-image.toptoon.net',
])

type ToptoonResource = 'catalog' | 'reader' | 'image'

export class ToptoonRequestError extends Error {}

function configuredProxy(): AxiosProxyConfig | undefined {
  const value = process.env.TOPTOON_PROXY?.trim()
  if (!value) return undefined
  try {
    const url = new URL(value)
    if (
      !['http:', 'https:'].includes(url.protocol) ||
      url.pathname !== '/' ||
      url.search ||
      url.hash
    ) {
      throw new Error('invalid proxy URL')
    }
    return {
      protocol: url.protocol.slice(0, -1),
      host: url.hostname.replace(/^\[|\]$/g, ''),
      port: Number(url.port || (url.protocol === 'https:' ? 443 : 80)),
      ...(url.username || url.password
        ? {
            auth: {
              username: decodeURIComponent(url.username),
              password: decodeURIComponent(url.password),
            },
          }
        : {}),
    }
  } catch {
    throw new ToptoonRequestError('TOPTOON_PROXY 格式无效，请使用 HTTP 或 HTTPS 代理地址')
  }
}

function requestError(error: unknown, kind: ToptoonResource, hostname: string) {
  const label = { catalog: '顶通作品目录', reader: '顶通免费後記阅读页', image: '顶通图片' }[kind]
  const detail = axios.isAxiosError(error) ? error : undefined
  const status = detail?.response?.status
  if (status === 407)
    return new ToptoonRequestError(`${label}请求失败，代理要求身份验证（HTTP 407）`)
  if (status && status >= 300 && status < 400) {
    const hint =
      kind === 'reader'
        ? '请在浏览器确认能打开该话，更新 TOPTOON_COOKIE 或绑定本地後記章包'
        : kind === 'catalog'
          ? '请在浏览器打开作品目录并检查会话，也可导入保存的目录 HTML'
          : '请检查素材链接或选择已整理对照目录'
    return new ToptoonRequestError(`${label}被重定向（HTTP ${status}）。${hint}`)
  }
  if (status === 401 || status === 403) {
    return new ToptoonRequestError(
      `${label}请求被拒绝（HTTP ${status}），请检查服务端网络与顶通会话`
    )
  }
  if (status) return new ToptoonRequestError(`${label}请求失败（HTTP ${status}）`)
  if (detail?.code === 'ECONNABORTED' || detail?.code === 'ETIMEDOUT') {
    return new ToptoonRequestError(
      `${label}请求超时（${hostname}），请检查服务端网络或配置 TOPTOON_PROXY`
    )
  }
  if (detail?.code === 'ENOTFOUND' || detail?.code === 'EAI_AGAIN') {
    return new ToptoonRequestError(
      `${label}域名解析失败（${hostname}），请检查服务端 DNS 或代理设置`
    )
  }
  if (detail?.code === 'ECONNREFUSED') {
    return new ToptoonRequestError(`${label}连接被拒绝，请确认服务端代理已启动且端口正确`)
  }
  const code = detail?.code?.match(/^[A-Z][A-Z0-9_]{0,39}$/)?.[0]
  return new ToptoonRequestError(`${label}读取失败（${hostname}${code ? `，${code}` : ''}）`)
}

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
  character: { name: string; description: string; image?: string; file?: string }[]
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

export function topToonUrl(input: string, kind: ToptoonResource) {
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

export async function fetchToptoon(input: string, kind: ToptoonResource) {
  const url = topToonUrl(input, kind)
  const cookie = pageHosts.has(url.hostname) ? process.env.TOPTOON_COOKIE : undefined
  if (kind === 'reader' && !cookie) throw new Error('下载免费後記需要配置 TOPTOON_COOKIE')
  const proxy = configuredProxy()
  try {
    const { data } = await axios.get<ArrayBuffer>(url.href, {
      responseType: 'arraybuffer',
      proxy,
      maxRedirects: 0,
      timeout: 15000,
      maxContentLength: kind === 'image' ? 24 * 1024 ** 2 : 2 * 1024 ** 2,
      headers: { Referer: `${origin}/`, ...(cookie ? { Cookie: cookie } : {}) },
    })
    return Buffer.from(data)
  } catch (error) {
    throw requestError(error, kind, url.hostname)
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

function seriesCover(html: string) {
  // The C# scraper takes the protocol-relative image value embedded in the page script.
  for (const [, value] of html.matchAll(/:\s*"(\/\/[^"\r\n]+)"/g)) {
    try {
      const url = topToonUrl(decode(value), 'image')
      if (/\/co_thumb\d+\//i.test(url.pathname)) return url.href
    } catch {
      continue
    }
  }
  return undefined
}

export function parseToptoonCatalog(html: string, includeDetails = true): ToptoonCatalog {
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
  if (!includeDetails) return { id, title, chapters, tags: [], assets: [], character: [] }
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
  const character = [...section('character').matchAll(/<li\b[^>]*>([\s\S]*?)<\/li\s*>/gi)]
    .map(([, card]) => ({
      name: text(block(card, 'characterName')),
      description: text(block(card, 'characterDescription')),
      image: imgs(card)[0],
    }))
    .filter((card) => card.name)
  return {
    id,
    title,
    author,
    star,
    describe: property('og:description'),
    tags: [...new Set(tags)],
    publishDate: chapters[0].pubDate,
    cover: seriesCover(html),
    character,
    chapters,
    assets: [
      ...numbered('banner', [...new Set(imgs(banner))]),
      ...numbered('thumbnail', imgs(previews)),
    ],
  }
}

export function parseToptoonReader(html: string) {
  return [...html.matchAll(/<[^>]+\bclass=['"][^'"]*\bcImg\b[^'"]*['"][^>]*>\s*(<img\b[^>]*>)/gi)]
    .map(([, tag]) => attr(tag, 'data-src') || attr(tag, 'src'))
    .filter(Boolean)
}
