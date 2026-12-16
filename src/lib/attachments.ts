export const maxBytes = 10 * 1024 * 1024
export const partBytes = 3 * 1024 * 1024
export const allowedTypes = [
  'image/jpeg', 'image/png', 'image/gif', 'image/webp', 'application/pdf',
  'application/msword', 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  'text/plain',
]

// Keep multipart requests below the host's request size limit.
export async function uploadAttachment(endpoint: string, file: File) {
  const parts = Math.ceil(file.size / partBytes)
  const digest = parts > 1 ? Array.from(new Uint8Array(
    await crypto.subtle.digest('SHA-256', await file.arrayBuffer())
  ), byte => byte.toString(16).padStart(2, '0')).join('') : ''
  for (let part = 0; ; part++) {
    const data = new FormData()
    if (parts > 1) {
      data.append('digest', digest)
      data.append('part', String(part))
      data.append('parts', String(parts))
      data.append('file', file.slice(part * partBytes, (part + 1) * partBytes, file.type), file.name)
    } else {
      data.append('file', file)
    }
    const result = await fetch(endpoint, { method: 'POST', body: data })
    if (result.status !== 202) return result
    if (part + 1 >= parts) throw new Error('Incomplete upload')
  }
}
