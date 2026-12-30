import { Types } from 'mongoose'
import { Journal } from '../models/Journal.js'
import { JourneyAlbum, type JourneyAlbumDocument } from '../models/JourneyAlbum.js'
import { JourneyHighlight, type JourneyHighlightDocument } from '../models/JourneyHighlight.js'
import { JourneyPhase, type JourneyPhaseDocument } from '../models/JourneyPhase.js'
import { MediaAsset, type MediaAssetDocument } from '../models/MediaAsset.js'
import { publicMedia } from '../media/service.js'
import {
  JourneyInputError,
  type JourneyAlbumInput,
  type JourneyHighlightInput,
  type JourneyPhaseInput,
  type JourneyPhaseUpdateInput,
  type JourneyTimelineInput,
} from './validation.js'

const EXCERPT_LENGTH = 220
const PREVIEW_DAY_LIMIT = 6
const THUMBNAIL_LIMIT = 3
// The album shows a day's journal photos first, then the moments taken that day.
const ALBUM_OWNER_TYPES = ['journal', 'moment'] as const
const albumOwners = { $in: [...ALBUM_OWNER_TYPES] }

type JournalSummary = {
  _id: Types.ObjectId
  contentLength: number
  contentPrefix: string
  createdAt: Date
  date: string
  updatedAt: Date
  version: number
}

type MediaDaySummary = {
  count: number
  date: string
  first: MediaAssetDocument
}

/** A day of the album: it has a journal, moments, or both. */
type AlbumDay = {
  date: string
  journal: JournalSummary | null
}

export class JourneyNotFoundError extends Error {
  override name = 'JourneyNotFoundError'
}

function ownerId(userId: string) {
  return new Types.ObjectId(userId)
}

function monthBounds(year: number, month: number) {
  const value = String(month).padStart(2, '0')
  const lastDay = new Date(Date.UTC(year, month, 0)).getUTCDate()
  return { from: `${year}-${value}-01`, to: `${year}-${value}-${String(lastDay).padStart(2, '0')}` }
}

function excerpt(content: string, contentLength = Array.from(content).length) {
  const value = content.trim()
  if (!value) return null
  const characters = Array.from(value)
  const shortened = characters.slice(0, EXCERPT_LENGTH).join('')
  return contentLength > EXCERPT_LENGTH || characters.length > EXCERPT_LENGTH ? `${shortened}…` : shortened
}

function publicHighlight(highlight: JourneyHighlightDocument) {
  return {
    createdAt: highlight.createdAt.toISOString(),
    id: highlight._id.toString(),
    sourceId: highlight.sourceId.toString(),
    sourceType: 'journal' as const,
  }
}

function imageResponse(media: MediaAssetDocument) {
  return publicMedia(media)
}

async function loadJournalSummaries(userId: Types.ObjectId, from: string, to: string) {
  return Journal.aggregate<JournalSummary>([
    { $match: { userId, date: { $gte: from, $lte: to } } },
    { $sort: { date: 1, _id: 1 } },
    { $project: {
      contentLength: { $strLenCP: '$content' },
      contentPrefix: { $substrCP: ['$content', 0, EXCERPT_LENGTH + 1] },
      createdAt: 1,
      date: 1,
      updatedAt: 1,
      version: 1,
    } },
  ])
}

async function loadHighlights(userId: Types.ObjectId, journals: JournalSummary[]) {
  const values = journals.length === 0 ? [] : await JourneyHighlight.find({
    userId,
    sourceType: 'journal',
    sourceId: { $in: journals.map((journal) => journal._id) },
  })
  return new Map(values.map((highlight) => [highlight.sourceId.toString(), publicHighlight(highlight)]))
}

async function loadMediaDaySummaries(userId: Types.ObjectId, from: string, to: string) {
  const rows = await MediaAsset.aggregate<{ _id: string; count: number; first: MediaAssetDocument }>([
    { $match: { userId, ownerType: albumOwners, ownerKey: { $gte: from, $lte: to }, status: 'ready' } },
    { $sort: { ownerKey: 1, ownerType: 1, createdAt: 1, _id: 1 } },
    { $group: { _id: '$ownerKey', count: { $sum: 1 }, first: { $first: '$$ROOT' } } },
    { $sort: { _id: 1 } },
  ])
  return rows.map((row) => ({ count: row.count, date: row._id, first: row.first }))
}

async function loadMediaDaySummariesForDates(userId: Types.ObjectId, dates: string[]) {
  if (dates.length === 0) return []
  const rows = await MediaAsset.aggregate<{ _id: string; count: number; first: MediaAssetDocument }>([
    { $match: { userId, ownerType: albumOwners, ownerKey: { $in: dates }, status: 'ready' } },
    { $sort: { ownerKey: 1, ownerType: 1, createdAt: 1, _id: 1 } },
    { $group: { _id: '$ownerKey', count: { $sum: 1 }, first: { $first: '$$ROOT' } } },
  ])
  return rows.map((row) => ({ count: row.count, date: row._id, first: row.first }))
}

async function loadImagesForDates(userId: Types.ObjectId, dates: string[], maximum = THUMBNAIL_LIMIT) {
  if (dates.length === 0) return new Map<string, ReturnType<typeof imageResponse>[]>()
  const images = await MediaAsset.find({
    userId,
    ownerType: albumOwners,
    ownerKey: { $in: dates },
    status: 'ready',
  }).sort({ ownerKey: 1, ownerType: 1, createdAt: 1, _id: 1 })
  const grouped = new Map<string, ReturnType<typeof imageResponse>[]>()
  for (const image of images) {
    const current = grouped.get(image.ownerKey) ?? []
    if (current.length < maximum) current.push(imageResponse(image))
    grouped.set(image.ownerKey, current)
  }
  return grouped
}

function evenlySelect<T>(values: T[], count: number) {
  if (count <= 0 || values.length === 0) return []
  if (values.length <= count) return values
  if (count === 1) return [values[Math.floor((values.length - 1) / 2)] as T]
  const indices = new Set<number>()
  for (let index = 0; index < count; index += 1) {
    indices.add(Math.round(index * (values.length - 1) / (count - 1)))
  }
  return [...indices].map((index) => values[index] as T)
}

type Highlights = Map<string, ReturnType<typeof publicHighlight>>

function highlightOf(day: AlbumDay, highlights: Highlights) {
  return day.journal ? highlights.get(day.journal._id.toString()) : undefined
}

function albumDays(journals: JournalSummary[], mediaDates: string[]): AlbumDay[] {
  const byDate = new Map<string, AlbumDay>(mediaDates.map((date) => [date, { date, journal: null }]))
  for (const journal of journals) byDate.set(journal.date, { date: journal.date, journal })
  return [...byDate.values()].sort((left, right) => left.date.localeCompare(right.date))
}

function selectPreviewDays(days: AlbumDay[], highlights: Highlights) {
  const featured = days.filter((day) => highlightOf(day, highlights))
  const selectedFeatured = evenlySelect(featured, Math.min(PREVIEW_DAY_LIMIT, featured.length))
  const selectedDates = new Set(selectedFeatured.map((day) => day.date))
  const remaining = days.filter((day) => !selectedDates.has(day.date))
  return [...selectedFeatured, ...evenlySelect(remaining, PREVIEW_DAY_LIMIT - selectedFeatured.length)]
    .sort((left, right) => left.date.localeCompare(right.date))
}

function chooseExcerpt(days: AlbumDay[], highlights: Highlights) {
  const withText = days.filter((day) => day.journal?.contentPrefix.trim())
  const selected = (withText.find((day) => highlightOf(day, highlights)) ?? withText[0])?.journal
  const text = selected ? excerpt(selected.contentPrefix, selected.contentLength) : null
  return selected && text ? { date: selected.date, text } : null
}

function automaticCoverDate(days: AlbumDay[], highlights: Highlights, media: Map<string, MediaDaySummary>) {
  return days.find((day) => highlightOf(day, highlights) && media.has(day.date))?.date
    ?? days.find((day) => media.has(day.date))?.date
    ?? null
}

async function loadManualCovers(userId: Types.ObjectId, albums: JourneyAlbumDocument[]) {
  const ids = albums.flatMap((album) => album.coverImageId ? [album.coverImageId] : [])
  const images = ids.length === 0 ? [] : await MediaAsset.find({
    _id: { $in: ids },
    userId,
    ownerType: albumOwners,
    status: 'ready',
  })
  return new Map(images.map((image) => [image._id.toString(), image]))
}

function resolveAlbumCover(
  album: JourneyAlbumDocument | undefined,
  from: string,
  to: string,
  manualCovers: Map<string, MediaAssetDocument>,
  automaticDate: string | null,
  mediaByDate: Map<string, MediaDaySummary>,
) {
  const selected = album?.coverImageId ? manualCovers.get(album.coverImageId.toString()) : undefined
  if (selected && selected.ownerKey >= from && selected.ownerKey <= to) {
    return { coverImage: imageResponse(selected), coverSource: 'manual' as const, selectedCoverImageId: selected._id.toString() }
  }
  const automatic = automaticDate ? mediaByDate.get(automaticDate)?.first : undefined
  return {
    coverImage: automatic ? imageResponse(automatic) : null,
    coverSource: automatic ? 'automatic' as const : 'none' as const,
    selectedCoverImageId: null,
  }
}

function dayCard(
  { date, journal }: AlbumDay,
  highlight: ReturnType<typeof publicHighlight> | undefined,
  imageCount: number,
  images: ReturnType<typeof imageResponse>[],
) {
  return {
    date,
    excerpt: journal ? excerpt(journal.contentPrefix, journal.contentLength) : null,
    highlight: highlight ?? null,
    imageCount,
    images,
    journalId: journal?._id.toString() ?? null,
  }
}

function pagination(page: number, limit: number, total: number) {
  return { limit, page, pages: total === 0 ? 0 : Math.ceil(total / limit), total }
}

export async function journeyYear(userId: string, year: number) {
  const userIdValue = ownerId(userId)
  const from = `${year}-01-01`
  const to = `${year}-12-31`
  const [journals, mediaRows, albums] = await Promise.all([
    loadJournalSummaries(userIdValue, from, to),
    loadMediaDaySummaries(userIdValue, from, to),
    JourneyAlbum.find({ userId: userIdValue, year }).sort({ month: 1 }),
  ])
  const highlights = await loadHighlights(userIdValue, journals)
  const manualCovers = await loadManualCovers(userIdValue, albums)
  const albumByMonth = new Map(albums.map((album) => [album.month, album]))
  const mediaByDate = new Map(mediaRows.map((row) => [row.date, row]))
  const days = albumDays(journals, mediaRows.map((row) => row.date))
  return {
    months: Array.from({ length: 12 }, (_, index) => {
      const month = index + 1
      const bounds = monthBounds(year, month)
      const monthDays = days.filter((day) => day.date >= bounds.from && day.date <= bounds.to)
      const album = albumByMonth.get(month)
      const cover = resolveAlbumCover(
        album,
        bounds.from,
        bounds.to,
        manualCovers,
        automaticCoverDate(monthDays, highlights, mediaByDate),
        mediaByDate,
      )
      return {
        ...cover,
        customTitle: album?.title ?? '',
        dayCount: monthDays.length,
        excerpt: chooseExcerpt(monthDays, highlights),
        imageCount: monthDays.reduce((total, day) => total + (mediaByDate.get(day.date)?.count ?? 0), 0),
        month,
        title: album?.title || `Tháng ${month}`,
      }
    }),
    year,
  }
}

export async function journeyMonth(userId: string, year: number, month: number) {
  const userIdValue = ownerId(userId)
  const bounds = monthBounds(year, month)
  const [journals, mediaRows, album] = await Promise.all([
    loadJournalSummaries(userIdValue, bounds.from, bounds.to),
    loadMediaDaySummaries(userIdValue, bounds.from, bounds.to),
    JourneyAlbum.findOne({ userId: userIdValue, year, month }),
  ])
  const highlights = await loadHighlights(userIdValue, journals)
  const days = albumDays(journals, mediaRows.map((row) => row.date))
  const previewDays = selectPreviewDays(days, highlights)
  const imagesByDate = await loadImagesForDates(userIdValue, previewDays.map((day) => day.date))
  const mediaByDate = new Map(mediaRows.map((row) => [row.date, row]))
  const manualCovers = await loadManualCovers(userIdValue, album ? [album] : [])
  return {
    album: {
      ...resolveAlbumCover(
        album ?? undefined,
        bounds.from,
        bounds.to,
        manualCovers,
        automaticCoverDate(days, highlights, mediaByDate),
        mediaByDate,
      ),
      customTitle: album?.title ?? '',
      dayCount: days.length,
      excerpt: chooseExcerpt(days, highlights),
      imageCount: mediaRows.reduce((total, row) => total + row.count, 0),
      month,
      title: album?.title || `Tháng ${month}`,
      year,
    },
    previewDays: previewDays.map((day) => dayCard(
      day,
      highlightOf(day, highlights),
      mediaByDate.get(day.date)?.count ?? 0,
      imagesByDate.get(day.date) ?? [],
    )),
  }
}

async function listDaysInRange(userIdValue: Types.ObjectId, from: string, to: string, page: number, limit: number) {
  const [journalDates, mediaDates] = await Promise.all([
    Journal.distinct('date', { userId: userIdValue, date: { $gte: from, $lte: to } }),
    MediaAsset.distinct('ownerKey', { userId: userIdValue, ownerType: albumOwners, ownerKey: { $gte: from, $lte: to }, status: 'ready' }),
  ])
  const allDates = [...new Set([...journalDates, ...mediaDates])].sort()
  return {
    days: await loadDayCards(userIdValue, allDates.slice((page - 1) * limit, page * limit)),
    from,
    pagination: pagination(page, limit, allDates.length),
    to,
  }
}

/** Cards for these dates, each of which has a journal, photos, or both. */
async function loadDayCards(userIdValue: Types.ObjectId, dates: string[]) {
  const documents = await Journal.find({ userId: userIdValue, date: { $in: dates } }).sort({ date: 1, _id: 1 })
  const journals: JournalSummary[] = documents.map((journal) => ({
    _id: journal._id,
    contentLength: Array.from(journal.content).length,
    contentPrefix: Array.from(journal.content).slice(0, EXCERPT_LENGTH + 1).join(''),
    createdAt: journal.createdAt,
    date: journal.date,
    updatedAt: journal.updatedAt,
    version: journal.version,
  }))
  const [highlights, mediaRows, imagesByDate] = await Promise.all([
    loadHighlights(userIdValue, journals),
    loadMediaDaySummariesForDates(userIdValue, dates),
    loadImagesForDates(userIdValue, dates),
  ])
  const mediaByDate = new Map(mediaRows.map((row) => [row.date, row]))
  return albumDays(journals, dates).map((day) => dayCard(
    day,
    highlightOf(day, highlights),
    mediaByDate.get(day.date)?.count ?? 0,
    imagesByDate.get(day.date) ?? [],
  ))
}

/** The same day one and six months ago, and in earlier years. Days that do not exist are left out. */
function anniversaries(date: string) {
  const [year = 0, month = 1, day = 1] = date.split('-').map(Number)
  return [1, 6, ...Array.from({ length: 30 }, (_, index) => (index + 1) * 12)].flatMap((monthsAgo) => {
    const value = new Date(Date.UTC(year, month - 1 - monthsAgo, day))
    return value.getUTCDate() === day ? [{ date: value.toISOString().slice(0, 10), monthsAgo }] : []
  })
}

export async function journeyMemories(userId: string, date: string) {
  const userIdValue = ownerId(userId)
  const candidates = anniversaries(date)
  const dates = candidates.map((candidate) => candidate.date)
  const [journalDates, mediaDates] = await Promise.all([
    // A journal can be empty when it only holds photos.
    Journal.distinct('date', { userId: userIdValue, date: { $in: dates }, content: /\S/ }),
    MediaAsset.distinct('ownerKey', { userId: userIdValue, ownerType: albumOwners, ownerKey: { $in: dates }, status: 'ready' }),
  ])
  const cards = new Map((await loadDayCards(userIdValue, [...new Set([...journalDates, ...mediaDates])])).map((card) => [card.date, card]))
  return {
    memories: candidates.flatMap(({ date: day, monthsAgo }) => {
      const card = cards.get(day)
      return card ? [{ ...card, monthsAgo }] : []
    }),
  }
}

export async function journeyDays(userId: string, input: JourneyTimelineInput) {
  return listDaysInRange(ownerId(userId), input.from, input.to, input.page, input.limit)
}

export async function journeyDay(userId: string, date: string) {
  const userIdValue = ownerId(userId)
  const journal = await Journal.findOne({ userId: userIdValue, date })
  const [highlight, images] = await Promise.all([
    journal ? JourneyHighlight.findOne({ userId: userIdValue, sourceType: 'journal', sourceId: journal._id }) : null,
    MediaAsset.find({ userId: userIdValue, ownerType: albumOwners, ownerKey: date, status: 'ready' }).sort({ ownerType: 1, createdAt: 1, _id: 1 }),
  ])
  if (!journal && images.length === 0) return { date, entry: null }
  return {
    date,
    entry: {
      content: journal?.content ?? '',
      createdAt: journal?.createdAt.toISOString() ?? null,
      date,
      highlight: highlight ? publicHighlight(highlight) : null,
      images: images.map(imageResponse),
      journalId: journal?._id.toString() ?? null,
      updatedAt: journal?.updatedAt.toISOString() ?? null,
      version: journal?.version ?? null,
    },
  }
}

export async function updateJourneyAlbum(userId: string, year: number, month: number, input: JourneyAlbumInput) {
  const userIdValue = ownerId(userId)
  const bounds = monthBounds(year, month)
  if (input.coverImageId && !await MediaAsset.exists({
    _id: input.coverImageId,
    userId: userIdValue,
    ownerType: albumOwners,
    ownerKey: { $gte: bounds.from, $lte: bounds.to },
    status: 'ready',
  })) throw new JourneyInputError('Ảnh bìa phải là ảnh nhật ký hoặc khoảnh khắc của chính bạn trong tháng này.')
  if (!input.title && input.coverImageId === null) {
    await JourneyAlbum.deleteOne({ userId: userIdValue, year, month })
  } else {
    await JourneyAlbum.updateOne(
      { userId: userIdValue, year, month },
      { $set: { coverImageId: input.coverImageId ? new Types.ObjectId(input.coverImageId) : null, title: input.title }, $setOnInsert: { userId: userIdValue, year, month } },
      { upsert: true },
    )
  }
  return journeyMonth(userId, year, month)
}

export async function journeyCoverOptions(userId: string, input: JourneyTimelineInput) {
  const userIdValue = ownerId(userId)
  const filter = {
    userId: userIdValue,
    ownerType: albumOwners,
    ownerKey: { $gte: input.from, $lte: input.to },
    status: 'ready' as const,
  }
  const [images, total] = await Promise.all([
    MediaAsset.find(filter).sort({ ownerKey: 1, ownerType: 1, createdAt: 1, _id: 1 }).skip((input.page - 1) * input.limit).limit(input.limit),
    MediaAsset.countDocuments(filter),
  ])
  return {
    images: images.map((image) => ({ date: image.ownerKey, image: imageResponse(image) })),
    pagination: pagination(input.page, input.limit, total),
  }
}

export async function createJourneyHighlight(userId: string, input: JourneyHighlightInput) {
  const userIdValue = ownerId(userId)
  if (!await Journal.exists({ _id: input.sourceId, userId: userIdValue })) {
    throw new JourneyNotFoundError('Không tìm thấy nhật ký để đánh dấu.')
  }
  const result = await JourneyHighlight.updateOne(
    { userId: userIdValue, sourceType: 'journal', sourceId: input.sourceId },
    { $setOnInsert: { userId: userIdValue, sourceType: 'journal', sourceId: input.sourceId } },
    { upsert: true },
  )
  const highlight = await JourneyHighlight.findOne({ userId: userIdValue, sourceType: 'journal', sourceId: input.sourceId })
  if (!highlight) throw new Error('Journey highlight upsert returned no document')
  return { created: result.upsertedCount === 1, highlight: publicHighlight(highlight) }
}

export async function deleteJourneyHighlight(userId: string, highlightId: string) {
  const result = await JourneyHighlight.deleteOne({ _id: highlightId, userId: ownerId(userId), sourceType: 'journal' })
  if (result.deletedCount !== 1) throw new JourneyNotFoundError('Không tìm thấy ký ức nổi bật.')
}

async function validPhaseCover(userId: Types.ObjectId, imageId: Types.ObjectId | null, startDate: string, endDate: string) {
  if (!imageId) return null
  return MediaAsset.findOne({
    _id: imageId,
    userId,
    ownerType: albumOwners,
    ownerKey: { $gte: startDate, $lte: endDate },
    status: 'ready',
  })
}

async function publicPhase(userId: Types.ObjectId, phase: JourneyPhaseDocument) {
  const cover = await validPhaseCover(userId, phase.coverImageId, phase.startDate, phase.endDate)
  return {
    coverImage: cover ? imageResponse(cover) : null,
    coverImageId: cover?._id.toString() ?? null,
    createdAt: phase.createdAt.toISOString(),
    endDate: phase.endDate,
    id: phase._id.toString(),
    introduction: phase.introduction,
    name: phase.name,
    startDate: phase.startDate,
    summary: phase.summary,
    updatedAt: phase.updatedAt.toISOString(),
  }
}

async function ensurePhaseCover(userId: Types.ObjectId, imageId: string | null, startDate: string, endDate: string) {
  if (imageId === null) return null
  const image = await validPhaseCover(userId, new Types.ObjectId(imageId), startDate, endDate)
  if (!image) throw new JourneyInputError('Ảnh bìa phải là ảnh nhật ký hoặc khoảnh khắc của chính bạn trong khoảng giai đoạn.')
  return image._id
}

export async function listJourneyPhases(userId: string) {
  const userIdValue = ownerId(userId)
  const phases = await JourneyPhase.find({ userId: userIdValue }).sort({ startDate: -1, endDate: -1, _id: -1 }).limit(100)
  return { phases: await Promise.all(phases.map((phase) => publicPhase(userIdValue, phase))) }
}

export async function createJourneyPhase(userId: string, input: JourneyPhaseInput) {
  const userIdValue = ownerId(userId)
  const phase = await JourneyPhase.create({
    ...input,
    coverImageId: await ensurePhaseCover(userIdValue, input.coverImageId, input.startDate, input.endDate),
    userId: userIdValue,
  })
  return publicPhase(userIdValue, phase)
}

export async function updateJourneyPhase(userId: string, phaseId: string, input: JourneyPhaseUpdateInput) {
  const userIdValue = ownerId(userId)
  const phase = await JourneyPhase.findOne({ _id: phaseId, userId: userIdValue })
  if (!phase) throw new JourneyNotFoundError('Không tìm thấy giai đoạn.')
  const startDate = input.startDate ?? phase.startDate
  const endDate = input.endDate ?? phase.endDate
  if (endDate < startDate) throw new JourneyInputError('endDate phải bằng hoặc sau startDate.')
  if ('coverImageId' in input) phase.coverImageId = await ensurePhaseCover(userIdValue, input.coverImageId ?? null, startDate, endDate)
  else if (!await validPhaseCover(userIdValue, phase.coverImageId, startDate, endDate)) phase.coverImageId = null
  if (input.name !== undefined) phase.name = input.name
  if (input.startDate !== undefined) phase.startDate = input.startDate
  if (input.endDate !== undefined) phase.endDate = input.endDate
  if (input.introduction !== undefined) phase.introduction = input.introduction
  if (input.summary !== undefined) phase.summary = input.summary
  await phase.save()
  return publicPhase(userIdValue, phase)
}

export async function journeyPhaseDays(userId: string, phaseId: string, page: number, limit: number) {
  const userIdValue = ownerId(userId)
  const phase = await JourneyPhase.findOne({ _id: phaseId, userId: userIdValue })
  if (!phase) throw new JourneyNotFoundError('Không tìm thấy giai đoạn.')
  return listDaysInRange(userIdValue, phase.startDate, phase.endDate, page, limit)
}

export async function deleteJourneyPhase(userId: string, phaseId: string) {
  const result = await JourneyPhase.deleteOne({ _id: phaseId, userId: ownerId(userId) })
  if (result.deletedCount !== 1) throw new JourneyNotFoundError('Không tìm thấy giai đoạn.')
}
