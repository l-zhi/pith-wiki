import { isChatImage, MAX_CHAT_IMAGE_BYTES, type ChatImage } from '../../../../src/llm/chatImages.js';

const MAX_SOURCE_BYTES = 20 * 1024 * 1024;
const MAX_EDGE = 1600;
export const CHAT_IMAGE_ACCEPT = 'image/png,image/jpeg,image/webp';

export function clipboardImages(clipboard: Pick<DataTransfer, 'items' | 'files'>): File[] {
  const fromItems = Array.from(clipboard.items).flatMap(item => {
    if (item.kind !== 'file' || !item.type.startsWith('image/')) return [];
    const file = item.getAsFile();
    return file ? [file] : [];
  });
  return fromItems.length ? fromItems : Array.from(clipboard.files).filter(file => file.type.startsWith('image/'));
}

/** Normalize photos/screenshots to bounded PNG or JPEG and discard file metadata. */
export async function prepareChatImage(file: File): Promise<ChatImage> {
  if (!CHAT_IMAGE_ACCEPT.split(',').includes(file.type) || !file.size || file.size > MAX_SOURCE_BYTES)
    throw new Error('unsupported image');
  const bitmap = await createImageBitmap(file);
  try {
    const scale = Math.min(1, MAX_EDGE / Math.max(bitmap.width, bitmap.height));
    const canvas = document.createElement('canvas');
    canvas.width = Math.max(1, Math.round(bitmap.width * scale));
    canvas.height = Math.max(1, Math.round(bitmap.height * scale));
    const ctx = canvas.getContext('2d', { alpha: false });
    if (!ctx) throw new Error('could not decode image');
    ctx.fillStyle = '#fff';
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    ctx.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
    const encode = (mime: ChatImage['mimeType']) => new Promise<Blob | null>(resolve => canvas.toBlob(resolve, mime, 0.9));
    let blob = await encode(file.type === 'image/jpeg' ? 'image/jpeg' : 'image/png');
    if (blob && blob.size > MAX_CHAT_IMAGE_BYTES) blob = await encode('image/jpeg');
    if (!blob || blob.size > MAX_CHAT_IMAGE_BYTES) throw new Error('image exceeds attachment limit');
    const url = await new Promise<string>((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(String(reader.result));
      reader.onerror = () => reject(new Error('could not read image'));
      reader.readAsDataURL(blob);
    });
    const image = { mimeType: blob.type, data: url.slice(url.indexOf(',') + 1) };
    if (!isChatImage(image)) throw new Error('invalid image');
    return image;
  } finally {
    bitmap.close();
  }
}
