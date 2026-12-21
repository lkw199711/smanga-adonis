import { test } from '@japa/runner'
import fs from 'node:fs/promises'
import path from 'node:path'
import os from 'node:os'
import { mock } from 'node:test'
import axios from 'axios'
import sharp from 'sharp'
import {
  fetchToptoon,
  parseToptoonCatalog,
  parseToptoonReader,
  topToonUrl,
} from '../../app/services/toptoon_source.js'
import {
  archiveHistory,
  copyForWork,
  inspectPageImages,
  inspectPages,
  inventoryToptoon,
  linkForWork,
  packChapter,
  readPage,
  workDirectory,
  zipPages,
} from '../../app/services/toptoon_files.js'

test('Toptoon reports network and reader failures without showing request credentials', async ({
  assert,
}) => {
  const previousProxy = process.env.TOPTOON_PROXY
  const previousCookie = process.env.TOPTOON_COOKIE
  const testCookie = 'session=fixture-secret'
  process.env.TOPTOON_PROXY = 'http://127.0.0.1:7897'
  process.env.TOPTOON_COOKIE = testCookie
  let code: string | undefined = 'ECONNABORTED'
  let status: number | undefined
  const get = mock.method(axios, 'get', async () => {
    throw {
      isAxiosError: true,
      code,
      response: status ? { status } : undefined,
      message: testCookie,
    }
  })
  try {
    await assert.rejects(
      () => fetchToptoon('https://www.toptoon.net/comic/epList/81', 'catalog'),
      /顶通作品目录请求超时.*TOPTOON_PROXY/
    )
    const [, options] = get.mock.calls[0].arguments
    assert.deepEqual(options.proxy, { protocol: 'http', host: '127.0.0.1', port: 7897 })
    assert.equal(options.headers.Cookie, testCookie)

    code = undefined
    status = 302
    await assert.rejects(
      () => fetchToptoon('https://www.toptoon.net/comic/epView/81/15', 'reader'),
      /^顶通免费後記阅读页被重定向（HTTP 302）。请在浏览器确认能打开该话，更新 TOPTOON_COOKIE 或绑定本地後記章包$/
    )
    status = 403
    await assert.rejects(
      () => fetchToptoon('https://tw-contents-image.toptoon.net/cover.jpg', 'image'),
      /顶通图片请求被拒绝（HTTP 403）/
    )
    assert.notProperty(get.mock.calls[2].arguments[1].headers, 'Cookie')
  } finally {
    get.mock.restore()
    for (const [key, value] of [
      ['TOPTOON_PROXY', previousProxy],
      ['TOPTOON_COOKIE', previousCookie],
    ]) {
      if (value === undefined) delete process.env[key!]
      else process.env[key!] = value
    }
  }
})

test('uses real Toptoon chapter entries across gaps in the site order', ({ assert }) => {
  const html = `
    <meta property="og:title" content="測試作品 - TOPTOON 漫畫">
    <li data-episode_idx="15" data-order="9"><a href="/comic/epView/81/15">
      <div class="title">後記 <span class="badge1"></span></div><button class="btn free">免費</button>
    </a></li>
    <li data-episode_idx='12' data-order='3'><a href='/comic/epView/81/12'>
      <span data-src='//tw-contents-image.toptoon.net/one.jpg'></span>
      <span data-src='//tw-contents-image.toptoon.net/two.jpg'></span>
      <div class='title'>第73話</div><div class='subTitle'>A &amp; B</div>
    </a></li>
    <section class="infoContent" data-type="character">
      <ul><li><div class='thumb'><img src='//tw-contents-image.toptoon.net/role.jpg'>
      <div class='characterName'>示例</div><div class='characterDescription'>資料</div></div></li></ul>
    </section>
  `
  const catalog = parseToptoonCatalog(html)
  const preview = parseToptoonCatalog(html, false)
  assert.equal(catalog.id, '81')
  assert.deepEqual(
    catalog.chapters.map((row) => row.title),
    ['第73話 A & B', '後記']
  )
  assert.lengthOf(catalog.chapters[0].images, 2)
  assert.isTrue(catalog.chapters[1].free)
  assert.equal(catalog.character[0].name, '示例')
  assert.deepEqual(
    preview.chapters.map(({ id, title, order }) => ({ id, title, order })),
    catalog.chapters.map(({ id, title, order }) => ({ id, title, order }))
  )
  assert.isTrue(preview.chapters[1].free)
  assert.deepEqual(preview.character, [])
  assert.deepEqual(preview.assets, [])
  assert.deepEqual(
    parseToptoonReader(
      `<div class="cImg"><img data-src="//tw-contents-image.toptoon.net/read.jpg?a=1&amp;b=2"></div>`
    ),
    ['//tw-contents-image.toptoon.net/read.jpg?a=1&b=2']
  )
  assert.throws(() => topToonUrl('https://toptoon.net.example.org/comic/epList/81', 'catalog'))
  assert.throws(() => topToonUrl('http://www.toptoon.net/comic/epList/81', 'catalog'))
})

test('pairs each character card and selects the C# series artwork from the page script', ({
  assert,
}) => {
  const html = `
    <meta property="og:title" content="測試作品 - TOPTOON 漫畫">
    <meta property="og:image" content="//tw-contents-image.toptoon.net/imgComic/co_thumb14/x2/share.jpg">
    <li data-episode_idx="12" data-order="1">
      <div class="title">第1話</div>
      <img data-src="//tw-contents-image.toptoon.net/imgComic/ep_thumb2/x2/chapter.jpg">
    </li>
    <section class="infoContent" data-type="character"><ul>
      <li><div class="characterName">沒有頭像</div>
        <div class="characterDescription">第一位的資料</div></li>
      <li><img data-src="//tw-contents-image.toptoon.net/second.jpg" src="/placeholder.png">
        <div class="characterName"><span>第二位</span></div></li>
      <li><img src="//tw-contents-image.toptoon.net/third.jpg">
        <div class="characterName">第&amp;三位</div><div class="characterDescription">第三位的資料</div></li>
    </ul></section>
    <script>
      const chapter = { "image": "//tw-contents-image.toptoon.net/imgComic/ep_thumb2/x2/chapter.jpg" };
      const art = { "image": "//tw-contents-image.toptoon.net/imgComic/co_thumb13/x2/main.jpg" };
      const later = { "image": "//tw-contents-image.toptoon.net/imgComic/co_thumb13/x2/other.jpg" };
    </script>
  `
  const catalog = parseToptoonCatalog(html)
  assert.equal(
    catalog.cover,
    'https://tw-contents-image.toptoon.net/imgComic/co_thumb13/x2/main.jpg'
  )
  assert.deepEqual(catalog.character, [
    { name: '沒有頭像', description: '第一位的資料', image: undefined },
    { name: '第二位', description: '', image: '//tw-contents-image.toptoon.net/second.jpg' },
    {
      name: '第&三位',
      description: '第三位的資料',
      image: '//tw-contents-image.toptoon.net/third.jpg',
    },
  ])
  assert.isUndefined(parseToptoonCatalog(html, false).cover)
  assert.isUndefined(parseToptoonCatalog(html.split('<script>')[0]).cover)
})

test('Windows uses hard links for source work files when the volume supports them', async ({
  assert,
}) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'smanga-toptoon-link-'))
  try {
    const source = path.join(root, 'page.jpg')
    const work = path.join(root, 'working.jpg')
    const imported = path.join(root, 'imported.jpg')
    await fs.writeFile(source, 'original page')

    await copyForWork(source, work)
    const original = await fs.stat(source, { bigint: true })
    const linked = await fs.stat(work, { bigint: true })
    assert.equal(original.ino, linked.ino)
    assert.equal(original.nlink, 2n)

    await copyForWork(source, imported, false)
    assert.equal((await fs.stat(imported)).nlink, 1)
    await fs.unlink(work)
    assert.equal(await fs.readFile(source, 'utf8'), 'original page')
  } finally {
    await fs.rm(root, { recursive: true, force: true })
  }
}).skip(process.platform !== 'win32', 'Windows hard-link behavior')

test('Windows falls back to an exclusive copy when the share cannot hard-link a file', async ({
  assert,
}) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'smanga-toptoon-link-fallback-'))
  let code = 'EXDEV'
  const link = mock.method(fs, 'link', async () => {
    throw Object.assign(new Error(`link failed: ${code}`), { code })
  })
  try {
    const source = path.join(root, 'page.jpg')
    await fs.writeFile(source, 'original page')

    for (const failure of ['EXDEV', 'ENOTSUP', 'EPERM']) {
      code = failure
      const destination = path.join(root, `${failure}.jpg`)
      assert.isFalse(await linkForWork(source, destination))
      await assert.rejects(() => fs.stat(destination), /ENOENT/)
      await copyForWork(source, destination)
      assert.equal(await fs.readFile(destination, 'utf8'), 'original page')
      assert.equal((await fs.stat(destination)).nlink, 1)

      await fs.writeFile(destination, 'existing file')
      await assert.rejects(() => copyForWork(source, destination), /EEXIST/)
      assert.equal(await fs.readFile(destination, 'utf8'), 'existing file')
    }

    code = 'EIO'
    await assert.rejects(() => copyForWork(source, path.join(root, 'failed.jpg')), /EIO/)
    assert.equal(await fs.readFile(source, 'utf8'), 'original page')
  } finally {
    link.mock.restore()
    await fs.rm(root, { recursive: true, force: true })
  }
}).skip(process.platform !== 'win32', 'Windows copy fallback')

test('splits local groups, blocks missing pages, and preserves source images while packing', async ({
  assert,
}) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'smanga-toptoon-'))
  try {
    const source = path.join(root, 'download')
    const first = path.join(source, '作品 73-74話')
    const next = path.join(source, '作品 75話')
    const unfinished = path.join(source, '作品 76話')
    await fs.mkdir(first, { recursive: true })
    await fs.mkdir(next)
    await fs.mkdir(unfinished)
    const jpg = await sharp({ create: { width: 12, height: 12, channels: 3, background: '#faa' } })
      .jpeg()
      .toBuffer()
    const official = await sharp({
      create: { width: 12, height: 12, channels: 3, background: '#aaa' },
    })
      .jpeg()
      .toBuffer()
    for (const name of ['73_01_a.jpg', '73_03_b.jpg', '74_01_c.jpg', 'cover.jpg'])
      await fs.writeFile(path.join(first, name), jpg)
    for (const name of ['01.jpg', 'cover.jpg']) await fs.writeFile(path.join(next, name), jpg)
    await fs.writeFile(path.join(unfinished, '76_01_x.jpg'), jpg)
    const inventory = await inventoryToptoon(source)
    assert.deepEqual([...inventory.chapters.keys()], ['73', '74', '75', '76'])
    assert.deepEqual([...inventory.foldersWithoutCover], ['作品 76話'])
    assert.deepEqual(inspectPages(inventory.chapters.get('73')!.pages), ['缺页：2'])
    assert.deepEqual(inspectPages(inventory.chapters.get('73')!.pages, 3), [
      '预期 3 页，实际 2 页',
      '缺页：2',
    ])
    assert.deepEqual(inspectPages(inventory.chapters.get('74')!.pages, 1), [])
    assert.deepEqual(inspectPages(inventory.chapters.get('75')!.pages), [])
    const lastPages = inventory.chapters.get('76')!.pages
    const foldersWithoutCover = [...inventory.foldersWithoutCover]
    assert.deepEqual(inspectPages(lastPages, undefined, foldersWithoutCover), [
      '下载分组 作品 76話 缺少可用的 cover.jpg，可能尚未下载完整',
    ])
    assert.deepEqual(inspectPages(lastPages, 1, foldersWithoutCover), [])
    await fs.writeFile(path.join(unfinished, 'cover.jpg'), '')
    assert.isTrue((await inventoryToptoon(source)).foldersWithoutCover.has('作品 76話'))

    const work = await workDirectory(path.join(source, '.smanga', 'work'))
    const target = path.join(root, '第74話.zip')
    await packChapter(inventory.chapters.get('74')!.pages, target, work, source)
    const output = await zipPages(target)
    assert.deepEqual(
      output.map((page) => page.entry),
      ['01.jpg']
    )
    assert.deepEqual(await readPage(output[0]), jpg)
    assert.deepEqual(inspectPages(output), [])
    assert.deepEqual(await inspectPageImages(output), [])
    assert.deepEqual(await fs.readFile(path.join(first, '74_01_c.jpg')), jpg)
    assert.deepEqual(await fs.readdir(work), [])
    assert.equal(await archiveHistory(inventory.covers, root, official), 1)
    assert.deepEqual(await fs.readFile(path.join(root, 'cover0.jpg')), jpg)
  } finally {
    await fs.rm(root, { recursive: true, force: true })
  }
})

test('finds corrupt page contents during decoding after the layout check passes', async ({
  assert,
}) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'smanga-toptoon-decode-'))
  try {
    const group = path.join(root, '作品 77話')
    await fs.mkdir(group)
    await fs.writeFile(path.join(group, '77_01_a.jpg'), 'invalid jpeg')
    const cover = await sharp({
      create: { width: 12, height: 12, channels: 3, background: '#faa' },
    })
      .jpeg()
      .toBuffer()
    await fs.writeFile(path.join(group, 'cover.jpg'), cover)
    const inventory = await inventoryToptoon(root)
    const pages = inventory.chapters.get('77')!.pages
    assert.deepEqual(inspectPages(pages, undefined, [...inventory.foldersWithoutCover]), [])
    assert.deepEqual(await inspectPageImages(pages), ['第 1 页图片损坏或不可读取'])
  } finally {
    await fs.rm(root, { recursive: true, force: true })
  }
})
