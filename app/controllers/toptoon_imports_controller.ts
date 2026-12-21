import type { HttpContext } from '@adonisjs/core/http'
import { z } from 'zod'
import { addTask } from '#services/queue_service'
import { getJob } from '#services/queue/sql_queue_repository'
import {
  createToptoonDraft,
  enqueueToptoonScan,
  preflightToptoon,
  readToptoonDraft,
  topToonJobName,
  topToonTargets,
} from '#services/toptoon_import'

const localPath = z.string().trim().min(1).max(2048)
const inputSchema = z
  .object({
    sourcePath: localPath,
    outputPath: localPath,
    scanAfterOrganize: z.boolean().default(false),
    pathId: z.number().int().positive().optional(),
    url: z.string().url().max(2048).optional(),
    html: z.string().min(1).max(900000).optional(),
    referencePath: localPath.optional(),
    workPath: localPath.optional(),
    expectedPages: z.record(z.number().int().min(1).max(10000)).optional(),
    bindings: z.record(z.string().trim().min(1).max(260)).optional(),
    downloadAppendix: z.boolean().optional(),
  })
  .refine(
    (input) => input.url || input.html || input.referencePath,
    '请提供顶通目录链接、HTML 或已整理对照目录'
  )

export default class ToptoonImportsController {
  private admin({ request, response }: HttpContext) {
    if ((request as any).user?.role === 'admin') return true
    response.status(403).json({ code: 403, message: '无权限' })
    return false
  }

  async targets(ctx: HttpContext) {
    if (!this.admin(ctx)) return
    return ctx.response.json({ code: 200, data: await topToonTargets() })
  }

  async preview(ctx: HttpContext) {
    if (!this.admin(ctx)) return
    const result = inputSchema.safeParse(ctx.request.all())
    if (!result.success)
      return ctx.response.status(422).json({ code: 422, message: result.error.issues[0]?.message })
    const userId = Number((ctx.request as any).userId)
    const id = await createToptoonDraft(result.data, userId)
    await preflightToptoon(id)
    return ctx.response.json({
      code: 200,
      data: { id, status: await readToptoonDraft(id, userId) },
    })
  }

  async show(ctx: HttpContext) {
    if (!this.admin(ctx)) return
    const id = z.string().uuid().safeParse(ctx.params.id)
    const status = id.success
      ? await readToptoonDraft(id.data, Number((ctx.request as any).userId))
      : null
    if (!status) {
      if (ctx.request.input('allowMissing') === 'true')
        return ctx.response.json({ code: 200, data: null })
      return ctx.response.status(404).json({ code: 404, message: '找不到整理计划' })
    }
    const jobId = z.coerce.number().int().positive().safeParse(ctx.request.input('jobId'))
    const job = jobId.success ? await getJob(jobId.data) : null
    const queueState =
      id.success && job?.data.command === 'taskToptoonImport' && job.data.args?.id === id.data
        ? job.status
        : undefined
    return ctx.response.json({ code: 200, data: status, queueState })
  }

  async submit(ctx: HttpContext) {
    if (!this.admin(ctx)) return
    const id = z.string().uuid().safeParse(ctx.params.id)
    const status = id.success
      ? await readToptoonDraft(id.data, Number((ctx.request as any).userId))
      : null
    if (!status || !id.success)
      return ctx.response.status(404).json({ code: 404, message: '找不到整理计划' })
    if (!['ready', 'failed'].includes(status.phase))
      return ctx.response
        .status(409)
        .json({ code: 409, message: '整理计划未通过预检或任务正在执行' })
    const job = await addTask({
      taskName: await topToonJobName(id.data),
      command: 'taskToptoonImport',
      args: { id: id.data },
      timeout: 7200000,
    })
    if (!job)
      return ctx.response
        .status(409)
        .json({ code: 409, message: '目标目录已有顶通整理任务在队列中' })
    return ctx.response
      .status(202)
      .json({ code: 200, message: '已加入整理队列', data: { jobId: job.id } })
  }

  async retryScan(ctx: HttpContext) {
    if (!this.admin(ctx)) return
    const id = z.string().uuid().safeParse(ctx.params.id)
    const status = id.success
      ? await readToptoonDraft(id.data, Number((ctx.request as any).userId))
      : null
    if (!status || !id.success)
      return ctx.response.status(404).json({ code: 404, message: '找不到整理计划' })
    if (status.phase !== 'done' || !status.scanPathId || status.scan?.phase !== 'failed')
      return ctx.response.status(409).json({ code: 409, message: '当前任务无需重试入库' })
    const job = await enqueueToptoonScan(id.data)
    if (!job) return ctx.response.status(409).json({ code: 409, message: '扫描任务正在排队或执行' })
    return ctx.response
      .status(202)
      .json({ code: 200, message: '已加入扫描队列', data: { jobId: job.id } })
  }
}
