import { DomainError } from '../../../domain-sdk/client.js'
import { createFeraeClient } from '../../../domain-sdk/browser-client.js'
import {
  analyzeBeam, canAnalyze, openBeamStudy, sampleBeam, type BeamStudy,
} from '../../../domain-sdk/engineering.js'

const el = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T
const width = el<HTMLSelectElement>('width')
const solve = el<HTMLButtonElement>('solve')
const status = el('status')
const stages: Record<string, string> = {
  'beam-model': '1/5 保存模型', 'beam-result': '2/5 求解梁单元',
  csv: '3/5 导出节点数据', svg: '4/5 绘图', markdown: '5/5 核对并生成报告',
}

function message(text: string, error = false) {
  status.toggleAttribute('data-error', error)
  status.textContent = text
}

function failure(error: unknown) {
  if (!(error instanceof DomainError)) {
    message('连接中断，请先到项目客户端查看已提交的计算任务。', true)
    return
  }
  const hints: Record<string, string> = {
    approval_required: '项目要求审批，请在项目客户端核对输入并申请执行。',
    constraint_violation: '新方案未通过项目约束，请在项目客户端核对限值和已保存的版本。',
    version_conflict: '项目版本已更新，请核对最新报告，或另起一组计算。',
    tool_unavailable: '梁求解器或绘图工具暂时不可用，请联系项目管理员。',
    invalid_id: '链接中的项目或报告编号无效。',
    invalid_beam: '此报告与当前教学算例不匹配，请在项目客户端中查看。',
  }
  if (error.status === 401 || error.status === 404 || (error.status === 403 && !hints[error.code])) {
    el('results').hidden = true
    el('project').textContent = '未连接'
    width.disabled = solve.disabled = true
    message(error.status === 401 ? '会话已过期，请刷新页面并重新登录。' : '项目或版本不可访问，请核对链接和权限。', true)
    return
  }
  message(hints[error.code] ?? `操作未完成（${error.code}），请检查项目客户端中的任务记录。`, true)
}

async function main() {
  const project_id = new URLSearchParams(location.search).get('project')
  if (!project_id) {
    el('project').textContent = '未选择项目'
    return message('请在链接中用 project 参数指定项目 UUID。', true)
  }
  const baseUrl = document.querySelector<HTMLMetaElement>('meta[name="ferae-origin"]')?.content || location.origin
  const sdk = createFeraeClient({ baseUrl, credentials: 'include' })
  window.addEventListener('pagehide', () => sdk.close(), { once: true })
  if (!(await sdk.auth.me()).user) {
    const button = el<HTMLButtonElement>('login')
    button.hidden = false
    button.onclick = async () => {
      button.disabled = true
      try { await sdk.auth.login(); location.reload() }
      catch { message('登录未完成，请确认通行密钥与站点配置。', true); button.disabled = false }
    }
    return message('请先使用已有的通行密钥登录。')
  }
  const client = sdk.project(project_id)
  const project = await client.project()
  el('project').textContent = project.title
  const detach = new AbortController()
  window.addEventListener('pagehide', () => detach.abort())
  window.addEventListener('pageshow', event => { if (event.persisted) location.reload() })

  let current: BeamStudy | undefined
  let busy = false
  function lock(value: boolean) {
    busy = value
    width.disabled = solve.disabled = el<HTMLButtonElement>('reset').disabled = value
  }

  async function download(study: BeamStudy, button: HTMLButtonElement) {
    button.disabled = true
    try {
      const bytes = await client.download(study.csv.id)
      const link = document.createElement('a')
      link.href = URL.createObjectURL(new Blob([bytes], { type: 'text/csv' }))
      link.download = `beam-${study.parameters.width_mm}mm-${study.csv.id}.csv`
      link.click()
      setTimeout(() => URL.revokeObjectURL(link.href), 1000)
    } finally {
      button.disabled = false
    }
  }

  // 对照同一工况下的宽度。旧版也必须由 SDK 按报告版本重新校验。
  async function reopen(id: string) {
    const study = await openBeamStudy(client, id)
    const p = study.parameters
    if (p.material !== sampleBeam.material || p.length_mm !== sampleBeam.length_mm ||
        p.height_mm !== sampleBeam.height_mm || p.payload.value !== sampleBeam.payload.value ||
        !Array.from(width.options).some(o => Number(o.value) === p.width_mm)) {
      throw new DomainError(422, 'invalid_beam')
    }
    return study
  }

  async function show(study: BeamStudy) {
    const prior = study.report.parent_id ? await reopen(study.report.parent_id) : undefined
    current = study
    history.replaceState(null, '', '#report=' + study.report.id)
    width.value = String(study.parameters.width_mm)
    el('current').textContent = `本次 · ${width.value} mm`
    el('prior').textContent = prior ? `上一版 · ${prior.parameters.width_mm} mm` : '上一版'
    const change = (value: number, base: number) => {
      const percent = (value / base - 1) * 100
      return (percent > 0 ? '+' : '') + percent.toFixed(2) + '%'
    }
    el('delta').textContent = prior
      ? `相较上一版，端部挠度 ${change(study.metrics.tip_mm, prior.metrics.tip_mm)}，梁质量 ${change(study.metrics.mass_kg, prior.metrics.mass_kg)}。`
      : '换一个宽度再计算，即可对照两个版本。'

    const table = el<HTMLTableSectionElement>('values')
    table.replaceChildren()
    function row(title: string, render: (item: BeamStudy) => string | HTMLElement) {
      const tr = table.insertRow()
      const label = document.createElement('th')
      label.scope = 'row'
      label.textContent = title
      tr.append(label)
      for (const item of [study, prior]) tr.insertCell().append(item ? render(item) : '—')
    }
    row('端部挠度 (mm)', s => s.metrics.tip_mm.toFixed(8))
    row('根部应力 (MPa)', s => s.metrics.root_mpa.toFixed(6))
    row('梁质量 (kg)', s => s.metrics.mass_kg.toFixed(3))
    row('报告版本', s => {
      const link = document.createElement('a')
      link.href = '#report=' + s.report.id
      link.target = '_blank'
      link.rel = 'noopener'
      link.textContent = s.report.id.slice(0, 8)
      link.title = s.report.id
      return link
    })
    row('节点数据', s => {
      const button = document.createElement('button')
      button.className = 'text'
      button.textContent = '下载 CSV'
      button.setAttribute('aria-label', `下载 ${s.parameters.width_mm} mm CSV`)
      button.onclick = () => download(s, button).catch(failure)
      return button
    })
    el('results').hidden = false
    message('已读取报告和固定输入。可收藏当前地址，稍后重新查看。')
  }

  el('reset').onclick = () => {
    history.replaceState(null, '', location.pathname + location.search)
    location.reload()
  }
  const report = new URLSearchParams(location.hash.slice(1)).get('report')
  if (report) await show(await reopen(report))
  if (!project.can_write || project.status !== 'active') return message('项目只读，无法开始新计算。')
  if (!canAnalyze((await client.catalog()).items)) return message('请联系管理员启用梁求解器和绘图工具。')
  lock(false)
  if (!report) message('选择宽度后开始计算，结果将保存到当前项目。')
  width.onchange = () => message(current
    ? `已选 ${width.value} mm，表中仍为上次完成的 ${current.parameters.width_mm} mm 方案。`
    : '计算结果将保存到当前项目。')
  el<HTMLFormElement>('form').onsubmit = async event => {
    event.preventDefault()
    if (busy || solve.disabled) return
    lock(true)
    try {
      const study = await analyzeBeam(client, { ...sampleBeam, width_mm: Number(width.value) }, {
        previous: current, detach: detach.signal,
        onProgress(stage) { message((stages[stage] ?? stage) + '…') },
      })
      await show(study)
      lock(false)
    } catch (error) {
      lock(false)
      failure(error)
    }
  }
}

main().catch(failure)
