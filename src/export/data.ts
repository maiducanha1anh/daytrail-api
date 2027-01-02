import { Types } from 'mongoose'
import { DayMood } from '../models/DayMood.js'
import { DayStickers } from '../models/DayStickers.js'
import { Journal } from '../models/Journal.js'
import { JourneyAlbum } from '../models/JourneyAlbum.js'
import { JourneyHighlight } from '../models/JourneyHighlight.js'
import { JourneyPhase } from '../models/JourneyPhase.js'
import { MediaAsset, type MediaOwnerType } from '../models/MediaAsset.js'
import { Profile } from '../models/Profile.js'
import { ProfileImage, type ProfileImageRole } from '../models/ProfileImage.js'
import { Task } from '../models/Task.js'
import { TaskSeries } from '../models/TaskSeries.js'
import { User } from '../models/User.js'

export type ExportedImage = {
  caption: string
  createdAt: Date
  /** The day the image belongs to; null for a profile image. */
  date: string | null
  /** Path inside the archive; null when the stored photo could not be found. */
  file: string | null
  id: string
  isDayCover?: boolean
  kind: MediaOwnerType | ProfileImageRole
  taskId?: string
  /** Only for a moment that is a short clip; `file` is then its first frame. */
  video?: string | null
}

/** One stored file and the field of its image that holds the path inside the archive. */
export type ImageSource = { field: 'file' | 'video'; image: ExportedImage; key: string }

const text = (id: Types.ObjectId | null) => id?.toString() ?? null

const FILE_NAMES: Record<ExportedImage['kind'], string> = {
  avatar: 'anh-dai-dien',
  decoration: 'anh-trang-tri',
  journal: 'nhat-ky',
  moment: 'khoanh-khac',
  task: 'cong-viec',
}

/** Everything one user has written, without passwords, sessions or storage details. */
export async function collectUserData(userId: string) {
  const owner = { userId: new Types.ObjectId(userId) }
  const [user, profile, profileImages, journals, tasks, series, albums, highlights, phases, media, moods, stickers] = await Promise.all([
    User.findById(owner.userId).orFail(),
    Profile.findOne(owner),
    ProfileImage.find({ ...owner, attached: true, status: 'ready' }).sort({ createdAt: 1, _id: 1 }),
    Journal.find(owner).sort({ date: 1 }),
    Task.find(owner).sort({ date: 1, startTime: 1, _id: 1 }),
    TaskSeries.find(owner).sort({ startDate: 1, _id: 1 }),
    JourneyAlbum.find(owner).sort({ year: 1, month: 1 }),
    JourneyHighlight.find(owner).sort({ createdAt: 1 }),
    JourneyPhase.find(owner).sort({ startDate: 1, _id: 1 }),
    MediaAsset.find({ ...owner, status: 'ready' }).sort({ ownerKey: 1, createdAt: 1, _id: 1 }),
    DayMood.find(owner).sort({ date: 1 }),
    DayStickers.find(owner).sort({ date: 1 }),
  ])

  const taskDates = new Map(tasks.map((task) => [task._id.toString(), task.date]))
  const counts = new Map<string, number>()
  function filePath(folder: string, kind: ExportedImage['kind']) {
    const stem = `anh/${folder}/${FILE_NAMES[kind]}`
    const count = (counts.get(stem) ?? 0) + 1
    counts.set(stem, count)
    return `${stem}-${count}.webp`
  }

  const mediaSources = media.flatMap((asset): ImageSource[] => {
    const date = asset.ownerType === 'task' ? taskDates.get(asset.ownerKey) ?? null : asset.ownerKey
    const file = filePath(date ?? 'khac', asset.ownerType)
    const image: ExportedImage = {
      caption: asset.caption,
      createdAt: asset.createdAt,
      date,
      file,
      id: asset._id.toString(),
      kind: asset.ownerType,
      ...(asset.coverChosenAt ? { isDayCover: true } : {}),
      ...(asset.ownerType === 'task' ? { taskId: asset.ownerKey } : {}),
      ...(asset.video ? { video: file.replace(/webp$/, asset.video.mimeType === 'video/mp4' ? 'mp4' : 'webm') } : {}),
    }
    return [
      { field: 'file', image, key: asset.objectKeyFull },
      ...(asset.video ? [{ field: 'video' as const, image, key: asset.video.objectKey }] : []),
    ]
  })
  const profileSources = profileImages.map((asset): ImageSource => ({
    field: 'file',
    image: {
      caption: asset.caption,
      createdAt: asset.createdAt,
      date: null,
      file: filePath('goc-cua-minh', asset.role),
      id: asset._id.toString(),
      kind: asset.role,
    },
    key: asset.objectKeyFull,
  }))

  const data = {
    format: 'daytrail-export',
    version: 1,
    exportedAt: new Date(),
    account: { createdAt: user.createdAt, displayName: user.displayName, email: user.email },
    profile: { about: profile?.about ?? '', aspiration: profile?.aspiration ?? '', tagline: profile?.tagline ?? '' },
    journals: journals.map((journal) => ({
      content: journal.content, createdAt: journal.createdAt, date: journal.date, id: journal._id.toString(), updatedAt: journal.updatedAt,
    })),
    moods: moods.map(({ date, mood }) => ({ date, mood })),
    stickers: stickers.map(({ date, stickers: names }) => ({ date, stickers: [...names] })),
    tasks: tasks.map((task) => ({
      alarm: task.alarm, completed: task.completed, completedAt: task.completedAt, createdAt: task.createdAt, date: task.date, description: task.description,
      endTime: task.endTime, group: task.group, id: task._id.toString(), name: task.name, note: task.note, originalDate: task.originalDate,
      priority: task.priority, repeat: task.repeat, seriesId: text(task.seriesId), startTime: task.startTime, updatedAt: task.updatedAt,
    })),
    taskSeries: series.map((item) => ({
      alarm: item.alarm, description: item.description, endDate: item.endDate, endTime: item.endTime, frequency: item.frequency, group: item.group,
      id: item._id.toString(), name: item.name, priority: item.priority, startDate: item.startDate, startTime: item.startTime,
      stoppedFromDate: item.stoppedFromDate, weekdays: [...item.weekdays],
    })),
    albums: albums.map((album) => ({ coverImageId: text(album.coverImageId), month: album.month, title: album.title, year: album.year })),
    highlights: highlights.map((highlight) => ({ sourceId: highlight.sourceId.toString(), sourceType: highlight.sourceType })),
    phases: phases.map((phase) => ({
      coverImageId: text(phase.coverImageId), endDate: phase.endDate, id: phase._id.toString(), introduction: phase.introduction,
      name: phase.name, startDate: phase.startDate, summary: phase.summary,
    })),
    images: mediaSources.filter(({ field }) => field === 'file').map(({ image }) => image),
    profileImages: profileSources.map(({ image }) => image),
  }
  return { data, sources: [...mediaSources, ...profileSources] }
}

export type ExportedData = Awaited<ReturnType<typeof collectUserData>>['data']
