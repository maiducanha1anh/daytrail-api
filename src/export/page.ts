import type { ExportedData, ExportedImage } from './data.js'

function escapeHtml(value: string) {
  return value.replace(/[&<>"']/g, (character) => `&#${character.charCodeAt(0)};`)
}

function dateLabel(value: string) {
  const [year, month, day] = value.split('-').map(Number)
  const date = new Date(Date.UTC(year ?? 0, (month ?? 1) - 1, day ?? 1))
  return new Intl.DateTimeFormat('vi-VN', { day: 'numeric', month: 'long', timeZone: 'UTC', weekday: 'long', year: 'numeric' }).format(date)
}

const shortDate = (value: string) => escapeHtml(value.split('-').reverse().join('/'))

function gallery(images: ExportedImage[]) {
  if (images.length === 0) return ''
  return `<div class="photos">${images.map((image) => {
    const caption = escapeHtml(image.caption)
    const picture = image.video
      ? `<video controls preload="metadata" src="${escapeHtml(image.video)}"${image.file ? ` poster="${escapeHtml(image.file)}"` : ''}></video>`
      : image.file
      ? `<a href="${escapeHtml(image.file)}"><img loading="lazy" src="${escapeHtml(image.file)}" alt="${caption}"></a>`
      : '<span class="missing">Không tải được ảnh này</span>'
    return `<figure>${picture}${caption ? `<figcaption>${caption}</figcaption>` : ''}</figure>`
  }).join('')}</div>`
}

const style = `body{margin:0 auto;max-width:820px;padding:32px 18px;color:#234438;background:#f7f5ee;font:16px/1.65 "Be Vietnam Pro","Segoe UI",system-ui,sans-serif}
h1,h2,h3{font-family:Lora,Cambria,"Noto Serif",serif;line-height:1.3}section{margin:18px 0;padding:20px;border:1px solid #dcded5;border-radius:12px;background:#fffdf8}
section h2{margin:0 0 10px;font-size:21px}h3{margin:18px 0 6px;font-size:16px}.muted{color:#5f665f}.text{white-space:pre-wrap;overflow-wrap:anywhere}
ul{margin:0;padding:0;list-style:none}li{margin:6px 0;overflow-wrap:anywhere}.note{margin:2px 0 0 26px;color:#5f665f;white-space:pre-wrap}
.photos{display:grid;grid-template-columns:repeat(auto-fill,minmax(170px,1fr));gap:10px;margin-top:12px}figure{margin:0}img,video{width:100%;border-radius:10px}
figcaption,.missing{color:#5f665f;font-size:14px}`

const MOOD_LABELS = { great: 'Tuyệt vời', good: 'Vui', okay: 'Bình thường', low: 'Buồn', bad: 'Rất tệ' }

/** A page that opens on any computer without DayTrail or a network connection. */
export function renderPage(data: ExportedData) {
  const moods = new Map(data.moods.map(({ date, mood }) => [date, MOOD_LABELS[mood]]))
  const dates = new Set([
    ...moods.keys(),
    ...data.journals.map((journal) => journal.date),
    ...data.tasks.map((task) => task.date),
    ...data.images.flatMap((image) => image.date ? [image.date] : []),
  ])
  const days = [...dates].sort().map((date) => {
    const journal = data.journals.find((item) => item.date === date)
    const tasks = data.tasks.filter((task) => task.date === date)
    const dayImages = data.images.filter((image) => image.date === date)
    const journalImages = dayImages.filter((image) => image.kind === 'journal')
    const moments = dayImages.filter((image) => image.kind === 'moment')
    const taskImages = dayImages.filter((image) => image.kind === 'task')
    return `<section><h2>${escapeHtml(dateLabel(date))}</h2>${
      moods.has(date) ? `<p class="muted">Tâm trạng: ${moods.get(date)}</p>` : ''}${
      journal?.content || journalImages.length ? `<h3>Nhật ký</h3>${journal?.content ? `<div class="text">${escapeHtml(journal.content)}</div>` : ''}${gallery(journalImages)}` : ''}${
      moments.length ? `<h3>Khoảnh khắc</h3>${gallery(moments)}` : ''}${
      tasks.length ? `<h3>Công việc</h3><ul>${tasks.map((task) => `<li>${task.completed ? '✓' : '○'} ${task.startTime}–${task.endTime} ${escapeHtml(task.name)}${
        [task.description, task.note].map((text) => text ? `<div class="note">${escapeHtml(text)}</div>` : '').join('')}</li>`).join('')}</ul>${gallery(taskImages)}` : ''}</section>`
  })
  const phases = data.phases.map((phase) => `<li><strong>${escapeHtml(phase.name)}</strong> <span class="muted">${shortDate(phase.startDate)} – ${shortDate(phase.endDate)}</span>${
    [phase.introduction, phase.summary].map((text) => text ? `<div class="note">${escapeHtml(text)}</div>` : '').join('')}</li>`)
  const { about, aspiration, tagline } = data.profile
  const aboutMe = [tagline, about, aspiration].filter(Boolean).map((text) => `<p class="text">${escapeHtml(text)}</p>`).join('')
  return `<!doctype html>
<html lang="vi"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>DayTrail của ${escapeHtml(data.account.displayName)}</title><style>${style}</style></head>
<body><h1>DayTrail của ${escapeHtml(data.account.displayName)}</h1><p class="muted">${data.journals.length} ngày nhật ký, ${data.tasks.length} công việc, ${data.images.length + data.profileImages.length} ảnh.</p>
${aboutMe || data.profileImages.length ? `<section><h2>Góc của mình</h2>${aboutMe}${gallery(data.profileImages)}</section>` : ''}
${phases.length ? `<section><h2>Giai đoạn</h2><ul>${phases.join('')}</ul></section>` : ''}
${days.join('\n')}
</body></html>
`
}
