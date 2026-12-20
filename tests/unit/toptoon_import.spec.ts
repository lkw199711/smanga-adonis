import { test } from '@japa/runner'
import fs from 'node:fs/promises'
import path from 'node:path'
import os from 'node:os'
import sharp from 'sharp'
import {
  parseToptoonCatalog,
  parseToptoonReader,
  topToonUrl,
} from '../../app/services/toptoon_source.js'
import {
  archiveHistory,
  inspectPages,
  inventoryToptoon,
  packChapter,
  readPage,
  workDirectory,
  zipPages,
} from '../../app/services/toptoon_files.js'

test('uses real Toptoon chapter entries across gaps in the site order', ({ assert }) => {
  const catalog = parseToptoonCatalog(`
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
      <div class='thumb'><img src='//tw-contents-image.toptoon.net/role.jpg'>
      <div class='characterName'>示例</div><div class='characterDescription'>資料</div></div>
    </section>
  `)
  assert.equal(catalog.id, '81')
  assert.deepEqual(
    catalog.chapters.map((row) => row.title),
    ['第73話 A & B', '後記']
  )
  assert.lengthOf(catalog.chapters[0].images, 2)
  assert.isTrue(catalog.chapters[1].free)
  assert.equal(catalog.character[0].name, '示例')
  assert.deepEqual(
    parseToptoonReader(
      `<div class="cImg"><img data-src="//tw-contents-image.toptoon.net/read.jpg?a=1&amp;b=2"></div>`
    ),
    ['//tw-contents-image.toptoon.net/read.jpg?a=1&b=2']
  )
  assert.throws(() => topToonUrl('https://toptoon.net.example.org/comic/epList/81', 'catalog'))
  assert.throws(() => topToonUrl('http://www.toptoon.net/comic/epList/81', 'catalog'))
})

test('splits local groups, blocks missing pages, and preserves source images while packing', async ({
  assert,
}) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'smanga-toptoon-'))
  try {
    const source = path.join(root, 'download')
    const first = path.join(source, '作品 73-74話')
    const next = path.join(source, '作品 75話')
    await fs.mkdir(first, { recursive: true })
    await fs.mkdir(next)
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
    const inventory = await inventoryToptoon(source)
    assert.deepEqual([...inventory.chapters.keys()], ['73', '74', '75'])
    assert.deepEqual(await inspectPages(inventory.chapters.get('73')!.pages, 3), [
      '预期 3 页，实际 2 页',
      '缺页：2',
    ])
    assert.deepEqual(await inspectPages(inventory.chapters.get('74')!.pages, 1), [])
    assert.include(
      (await inspectPages(inventory.chapters.get('75')!.pages)).join(''),
      '无法验证末尾'
    )

    const work = await workDirectory(path.join(source, '.smanga', 'work'))
    const target = path.join(root, '第74話.zip')
    await packChapter(inventory.chapters.get('74')!.pages, target, work, source)
    const output = await zipPages(target)
    assert.deepEqual(
      output.map((page) => page.entry),
      ['01.jpg']
    )
    assert.deepEqual(await readPage(output[0]), jpg)
    assert.deepEqual(await fs.readFile(path.join(first, '74_01_c.jpg')), jpg)
    assert.deepEqual(await fs.readdir(work), [])
    assert.equal(await archiveHistory(inventory.covers, root, official), 1)
    assert.deepEqual(await fs.readFile(path.join(root, 'cover0.jpg')), jpg)
  } finally {
    await fs.rm(root, { recursive: true, force: true })
  }
})
