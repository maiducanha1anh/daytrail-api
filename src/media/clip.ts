import { MediaTooLargeError, MediaUnsupportedTypeError } from './errors.js'

/** The app records five seconds at most, about 2 MB; this leaves room for phones that ignore the requested quality. */
export const CLIP_MAX_BYTES = 8 * 1024 * 1024

export type ClipMimeType = 'video/mp4' | 'video/webm'

/** Reads the type from the file itself, because the name and type sent by a client can be wrong. */
export function clipMimeType(input: Buffer): ClipMimeType {
  if (input.length > CLIP_MAX_BYTES) throw new MediaTooLargeError('Mỗi video không được vượt quá 8 MiB.')
  if (input.length > 12 && input.toString('latin1', 4, 8) === 'ftyp') return 'video/mp4'
  if (input.length > 12 && input.readUInt32BE(0) === 0x1a45dfa3) return 'video/webm'
  throw new MediaUnsupportedTypeError('Chỉ hỗ trợ video MP4 hoặc WebM.')
}
