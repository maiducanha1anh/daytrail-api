import { Types } from 'mongoose'
import { Journal } from '../models/Journal.js'
import { Task } from '../models/Task.js'

export const SEARCH_MIN_LENGTH = 2
export const SEARCH_MAX_LENGTH = 100
const RESULT_LIMIT = 30
const BEFORE_MATCH = 50
const EXCERPT_LENGTH = 160

const composed = (value: string) => value.normalize('NFC').toLowerCase()

/** "Đà Lạt" becomes "da lat", one character for each character of the composed text. */
function withoutAccents(value: string) {
  return Array.from(composed(value), (character) => character.normalize('NFD').replace(/\p{M}/gu, '').replace('đ', 'd') || character).join('')
}

/** Accents typed in the query must match; a query without accents matches either way. */
function matcher(query: string) {
  const exact = composed(query)
  const folded = withoutAccents(query)
  const accented = exact !== folded
  return (text: string) => accented ? composed(text).indexOf(exact) : withoutAccents(text).indexOf(folded)
}

function excerpt(text: string, position: number) {
  const value = text.normalize('NFC')
  const start = position <= BEFORE_MATCH ? 0 : position - BEFORE_MATCH
  const end = start + EXCERPT_LENGTH
  return `${start > 0 ? '…' : ''}${value.slice(start, end).trim()}${end < value.length ? '…' : ''}`
}

const daysApart = (date: string, today: string) => Math.abs(Date.parse(date) - Date.parse(today))

/** Reads one person's own text, newest first, so matching can ignore Vietnamese accents. */
export async function searchUser(userId: string, query: string) {
  const owner = { userId: new Types.ObjectId(userId) }
  const find = matcher(query)
  const today = new Date().toISOString().slice(0, 10)

  const journals: { date: string; excerpt: string }[] = []
  for await (const { content, date } of Journal.find(owner, { content: 1, date: 1 }).sort({ date: -1 }).lean().cursor()) {
    const position = find(content)
    if (position < 0) continue
    journals.push({ date, excerpt: excerpt(content, position) })
    if (journals.length === RESULT_LIMIT) break
  }

  type Found = { completed: boolean; date: string; excerpt: string | null; id: string; name: string; repeats: boolean; startTime: string }
  // A repeating task has one row per day; show only the one closest to today.
  const tasks = new Map<string, Found>()
  const fields = { completed: 1, date: 1, description: 1, name: 1, note: 1, seriesId: 1, startTime: 1 }
  for await (const task of Task.find(owner, fields).sort({ date: -1, startTime: 1 }).lean().cursor()) {
    const id = task._id.toString()
    const key = task.seriesId?.toString() ?? id
    const previous = tasks.get(key)
    if (previous ? daysApart(task.date, today) >= daysApart(previous.date, today) : tasks.size === RESULT_LIMIT) continue
    const texts = [task.name, task.description ?? '', task.note ?? '']
    const index = texts.findIndex((text) => find(text) >= 0)
    if (index < 0) continue
    const text = texts[index] ?? ''
    tasks.set(key, {
      completed: task.completed, date: task.date, excerpt: index === 0 ? null : excerpt(text, find(text)),
      id, name: task.name, repeats: Boolean(task.seriesId), startTime: task.startTime,
    })
  }
  return { journals, tasks: [...tasks.values()].sort((left, right) => right.date.localeCompare(left.date)) }
}
