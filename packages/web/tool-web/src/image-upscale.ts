/**
 * Upscale small 8-bit non-interlaced PNG images before vision-model calls.
 * Many chart screenshots are narrow enough that small gaps between curves
 * vanish at the model's vision resolution; a 2-3x bilinear scale makes
 * relative positions easier to read without changing the source file.
 */

import { deflateSync, inflateSync } from 'node:zlib'

const PNG_SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]
const CHANNELS_BY_COLOR_TYPE: Record<number, number> = { 0: 1, 2: 3, 4: 2, 6: 4 }

const CRC_TABLE = (() => {
  const table = new Uint32Array(256)
  for (let index = 0; index < 256; index += 1) {
    let value = index
    for (let bit = 0; bit < 8; bit += 1) {
      value = (value & 1) === 1 ? 0xedb88320 ^ (value >>> 1) : value >>> 1
    }
    table[index] = value >>> 0
  }
  return table
})()

function crc32(data: Uint8Array): number {
  let value = 0xffffffff
  for (const byte of data) value = CRC_TABLE[(value ^ byte) & 0xff]! ^ (value >>> 8)
  return (value ^ 0xffffffff) >>> 0
}

function pngChunk(type: string, data: Uint8Array): Buffer {
  const length = Buffer.alloc(4)
  length.writeUInt32BE(data.length)
  const typeBytes = Buffer.from(type, 'ascii')
  const checksum = Buffer.alloc(4)
  checksum.writeUInt32BE(crc32(Buffer.concat([typeBytes, data])))
  return Buffer.concat([length, typeBytes, data, checksum])
}

function paeth(a: number, b: number, c: number): number {
  const p = a + b - c
  const pa = Math.abs(p - a)
  const pb = Math.abs(p - b)
  const pc = Math.abs(p - c)
  return pa <= pb && pa <= pc ? a : pb <= pc ? b : c
}

interface DecodedPng {
  width: number
  height: number
  rgba: Uint8Array
}

function decodePng(data: Uint8Array): DecodedPng | undefined {
  if (data.length < 33 || !PNG_SIGNATURE.every((byte, index) => data[index] === byte)) return undefined
  const view = new DataView(data.buffer, data.byteOffset, data.byteLength)
  let width = 0
  let height = 0
  let bitDepth = 0
  let colorType = -1
  let interlace = 0
  let hasHeader = false
  const idat: Buffer[] = []
  let offset = 8
  while (offset + 12 <= data.length) {
    const length = view.getUint32(offset)
    const type = Buffer.from(data.subarray(offset + 4, offset + 8)).toString('ascii')
    const start = offset + 8
    const end = start + length
    if (end + 4 > data.length) return undefined
    if (type === 'IHDR') {
      if (length !== 13) return undefined
      width = view.getUint32(start)
      height = view.getUint32(start + 4)
      bitDepth = data[start + 8]!
      colorType = data[start + 9]!
      interlace = data[start + 12]!
      hasHeader = true
    } else if (type === 'IDAT') {
      idat.push(Buffer.from(data.subarray(start, end)))
    } else if (type === 'IEND') {
      break
    }
    offset = end + 4
  }
  const channels = CHANNELS_BY_COLOR_TYPE[colorType]
  if (!hasHeader || channels === undefined || bitDepth !== 8 || interlace !== 0 || width === 0 || height === 0) {
    return undefined
  }
  if (idat.length === 0) return undefined
  let inflated: Buffer
  try {
    inflated = inflateSync(Buffer.concat(idat))
  } catch (_error) {
    return undefined
  }
  const stride = width * channels
  if (inflated.length < height * (stride + 1)) return undefined

  const scanlines = new Uint8Array(height * stride)
  for (let y = 0; y < height; y += 1) {
    const source = y * (stride + 1)
    const filter = inflated[source]!
    const row = source + 1
    const rowOut = y * stride
    const prevOut = (y - 1) * stride
    for (let x = 0; x < stride; x += 1) {
      const a = x >= channels ? scanlines[rowOut + x - channels]! : 0
      const b = y > 0 ? scanlines[prevOut + x]! : 0
      const c = y > 0 && x >= channels ? scanlines[prevOut + x - channels]! : 0
      const raw = inflated[row + x]!
      const value = filter === 0 ? raw
        : filter === 1 ? raw + a
          : filter === 2 ? raw + b
            : filter === 3 ? raw + ((a + b) >> 1)
              : filter === 4 ? raw + paeth(a, b, c)
                : NaN
      if (Number.isNaN(value)) return undefined
      scanlines[rowOut + x] = value & 0xff
    }
  }

  const rgba = new Uint8Array(width * height * 4)
  for (let index = 0; index < width * height; index += 1) {
    const source = index * channels
    const target = index * 4
    if (colorType === 0) {
      const gray = scanlines[source]!
      rgba[target] = gray
      rgba[target + 1] = gray
      rgba[target + 2] = gray
      rgba[target + 3] = 255
    } else if (colorType === 2) {
      rgba[target] = scanlines[source]!
      rgba[target + 1] = scanlines[source + 1]!
      rgba[target + 2] = scanlines[source + 2]!
      rgba[target + 3] = 255
    } else if (colorType === 4) {
      const gray = scanlines[source]!
      rgba[target] = gray
      rgba[target + 1] = gray
      rgba[target + 2] = gray
      rgba[target + 3] = scanlines[source + 1]!
    } else {
      rgba[target] = scanlines[source]!
      rgba[target + 1] = scanlines[source + 1]!
      rgba[target + 2] = scanlines[source + 2]!
      rgba[target + 3] = scanlines[source + 3]!
    }
  }
  return { width, height, rgba }
}

/** Bilinear upscale a small PNG to aid vision-model chart reading; returns undefined when not applicable. */
export function upscalePngForVision(data: Uint8Array): { data: Uint8Array; scale: number } | undefined {
  const decoded = decodePng(data)
  if (decoded === undefined) return undefined
  const { width, height, rgba } = decoded
  const maxDimension = Math.max(width, height)
  if (Math.min(width, height) < 64 || maxDimension >= 900 || width * height > 400_000) return undefined
  const scale = maxDimension <= 450 ? 3 : 2
  const outWidth = width * scale
  const outHeight = height * scale
  const out = Buffer.alloc(outWidth * outHeight * 4)
  for (let dy = 0; dy < outHeight; dy += 1) {
    const sy = (dy + 0.5) / scale - 0.5
    let y0 = Math.floor(sy)
    let fy = sy - y0
    if (y0 < 0) { y0 = 0; fy = 0 } else if (y0 >= height - 1) { y0 = height - 1; fy = 0 }
    const y1 = Math.min(height - 1, y0 + 1)
    for (let dx = 0; dx < outWidth; dx += 1) {
      const sx = (dx + 0.5) / scale - 0.5
      let x0 = Math.floor(sx)
      let fx = sx - x0
      if (x0 < 0) { x0 = 0; fx = 0 } else if (x0 >= width - 1) { x0 = width - 1; fx = 0 }
      const x1 = Math.min(width - 1, x0 + 1)
      const topLeft = (y0 * width + x0) * 4
      const topRight = (y0 * width + x1) * 4
      const bottomLeft = (y1 * width + x0) * 4
      const bottomRight = (y1 * width + x1) * 4
      const target = (dy * outWidth + dx) * 4
      for (let channel = 0; channel < 4; channel += 1) {
        const top = rgba[topLeft + channel]! * (1 - fx) + rgba[topRight + channel]! * fx
        const bottom = rgba[bottomLeft + channel]! * (1 - fx) + rgba[bottomRight + channel]! * fx
        out[target + channel] = Math.round(top * (1 - fy) + bottom * fy)
      }
    }
  }
  const stride = outWidth * 4
  const raw = Buffer.alloc((stride + 1) * outHeight)
  for (let y = 0; y < outHeight; y += 1) {
    out.copy(raw, y * (stride + 1) + 1, y * stride, (y + 1) * stride)
  }
  const header = Buffer.alloc(13)
  header.writeUInt32BE(outWidth, 0)
  header.writeUInt32BE(outHeight, 4)
  header[8] = 8
  header[9] = 6
  const encoded = Buffer.concat([
    Buffer.from(PNG_SIGNATURE),
    pngChunk('IHDR', header),
    pngChunk('IDAT', deflateSync(raw)),
    pngChunk('IEND', Buffer.alloc(0)),
  ])
  return { data: encoded, scale }
}
