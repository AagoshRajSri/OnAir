import { dialog, BrowserWindow } from 'electron'
import { promises as fs } from 'fs'
import { extname, basename, isAbsolute } from 'path'
import { IPC } from '../shared/types'
import type { ContentIncomingPayload } from '../shared/types'
import { importTxt } from './importers/txt'
import { importPdf } from './importers/pdf'
import { importDocx } from './importers/docx'
import { deliverContentToWindow, setSuppressAutoHide } from './window'

const MAX_BYTES = 10_485_760 // 10 MB
const MAX_IMPORT_CHARS = 500_000
const ALLOWED_EXTENSIONS = new Set(['.txt', '.pdf', '.docx'])
const WINDOWS_RESERVED_NAME_RE = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i

export async function openFileDialog(win: BrowserWindow): Promise<string | null> {
  setSuppressAutoHide(true)
  try {
    const result = await dialog.showOpenDialog(win, {
      properties: ['openFile'],
      filters: [{ name: 'Text, PDF, Word', extensions: ['txt', 'pdf', 'docx'] }]
    })
    if (result.canceled || result.filePaths.length === 0) return null
    return result.filePaths[0]
  } finally {
    setSuppressAutoHide(false)
  }
}

export async function importFile(filePath: string, win: BrowserWindow): Promise<string> {
  if (typeof filePath !== 'string' || !filePath.trim() || filePath.startsWith('\\\\') || !isAbsolute(filePath)) {
    throw new Error('Invalid local file path')
  }
  const base = basename(filePath)
  if (WINDOWS_RESERVED_NAME_RE.test(base)) {
    throw new Error('Unsupported device path')
  }
  const ext = extname(filePath).toLowerCase()

  if (!ALLOWED_EXTENSIONS.has(ext)) {
    win.webContents.send(IPC.toast, 'Unsupported file type. Use TXT, PDF or DOCX.')
    throw new Error('Unsupported file type')
  }

  const stat = await fs.stat(filePath)
  if (!stat.isFile()) {
    throw new Error('Selected path is not a file')
  }
  if (stat.size > MAX_BYTES) {
    win.webContents.send(IPC.toast, 'File is over 10 MB.')
    throw new Error('File is over 10 MB.')
  }

  let text =
    ext === '.txt'
      ? await importTxt(filePath)
      : ext === '.pdf'
        ? await importPdf(filePath, win)
        : await importDocx(filePath, win)

  if (text.length > MAX_IMPORT_CHARS) {
    text = text.slice(0, MAX_IMPORT_CHARS)
  }

  const payload: ContentIncomingPayload = {
    text,
    source: 'file',
    fileName: base,
    sentAt: Date.now()
  }
  deliverContentToWindow(win, payload)
  return text
}
