import type { EmailMessage } from './sender.js'

function escapeHtml(value: string) {
  return value
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;')
}

function actionEmail(input: { actionLabel: string; displayName: string; expires: string; introduction: string; subject: string; url: string }): EmailMessage {
  const displayName = escapeHtml(input.displayName)
  const url = escapeHtml(input.url)
  return {
    subject: input.subject,
    text: `Chào ${input.displayName},\n\n${input.introduction}\n\n${input.actionLabel}: ${input.url}\n\nLiên kết có hiệu lực ${input.expires}. Nếu bạn không thực hiện yêu cầu này, hãy bỏ qua email.`,
    html: `<p>Chào ${displayName},</p><p>${escapeHtml(input.introduction)}</p><p><a href="${url}">${escapeHtml(input.actionLabel)}</a></p><p>Liên kết có hiệu lực ${escapeHtml(input.expires)}. Nếu bạn không thực hiện yêu cầu này, hãy bỏ qua email.</p>`,
    to: '',
  }
}

export function passwordResetEmail(displayName: string, to: string, url: string): EmailMessage {
  return {
    ...actionEmail({
      actionLabel: 'Đặt lại mật khẩu',
      displayName,
      expires: 'trong 30 phút',
      introduction: 'DayTrail nhận được yêu cầu đặt lại mật khẩu cho tài khoản của bạn.',
      subject: 'Đặt lại mật khẩu DayTrail',
      url,
    }),
    to,
  }
}

export function verificationEmail(displayName: string, to: string, url: string): EmailMessage {
  return {
    ...actionEmail({
      actionLabel: 'Xác minh email',
      displayName,
      expires: 'trong 24 giờ',
      introduction: 'Hãy xác minh địa chỉ email để hoàn tất thông tin tài khoản DayTrail.',
      subject: 'Xác minh email DayTrail',
      url,
    }),
    to,
  }
}

export function storageUsageEmail(to: string, usage: { bucket: string; freeBytes: number; usedBytes: number }): EmailMessage {
  const gigabytes = (bytes: number) => (bytes / 1_000_000_000).toLocaleString('vi-VN', { maximumFractionDigits: 2 })
  const percent = Math.floor((usage.usedBytes / usage.freeBytes) * 100)
  const exceeded = usage.usedBytes >= usage.freeBytes
  const summary = `Kho ảnh ${usage.bucket} đang dùng ${gigabytes(usage.usedBytes)} GB trên ${gigabytes(usage.freeBytes)} GB miễn phí (${percent}%).`
  const consequence = exceeded
    ? 'Dung lượng đã vượt mức miễn phí của Cloudflare R2, nên phần vượt có thể bị tính phí.'
    : 'Hiện chưa vượt mức miễn phí. Khi vượt, Cloudflare R2 có thể tính phí cho phần vượt.'
  const advice = 'Mức miễn phí tính chung cho mọi kho ảnh trong tài khoản Cloudflare. Hãy mở mục R2 trong Cloudflare để xem tổng dung lượng và chi phí.'
  return {
    to,
    subject: exceeded ? 'DayTrail: kho ảnh đã vượt mức miễn phí' : `DayTrail: kho ảnh đã dùng ${percent}% mức miễn phí`,
    text: `${summary}\n\n${consequence}\n\n${advice}`,
    html: `<p>${escapeHtml(summary)}</p><p>${consequence}</p><p>${advice}</p>`,
  }
}

export function passwordChangedEmail(displayName: string, to: string): EmailMessage {
  return {
    to,
    subject: 'Mật khẩu DayTrail đã thay đổi',
    text: `Chào ${displayName},\n\nMật khẩu DayTrail của bạn vừa được thay đổi. Tất cả phiên đăng nhập cũ đã bị thu hồi. Nếu bạn không thực hiện thay đổi này, hãy liên hệ người quản trị dịch vụ.`,
    html: `<p>Chào ${escapeHtml(displayName)},</p><p>Mật khẩu DayTrail của bạn vừa được thay đổi. Tất cả phiên đăng nhập cũ đã bị thu hồi.</p><p>Nếu bạn không thực hiện thay đổi này, hãy liên hệ người quản trị dịch vụ.</p>`,
  }
}
