/** Bounded raster attachments shared by the desktop composer and session history. */
export const MAX_CHAT_IMAGES = 4;
export const MAX_CHAT_IMAGE_BYTES = 2 * 1024 * 1024;

export interface ChatImage {
  mimeType: 'image/png' | 'image/jpeg';
  data: string;
}

export function isChatImage(value: unknown): value is ChatImage {
  if (!value || typeof value !== 'object') return false;
  const { mimeType, data } = value as Partial<ChatImage>;
  if (typeof data !== 'string' || data.length < 16 || data.length % 4
    || data.length > Math.ceil(MAX_CHAT_IMAGE_BYTES / 3) * 4
    || !/^[A-Za-z0-9+/]+={0,2}$/.test(data)) return false;
  const padding = data.endsWith('==') ? 2 : data.endsWith('=') ? 1 : 0;
  if (data.length / 4 * 3 - padding > MAX_CHAT_IMAGE_BYTES) return false;
  const header = atob(data.slice(0, 16));
  return mimeType === 'image/png' ? header.startsWith('\x89PNG\r\n\x1a\n')
    : mimeType === 'image/jpeg' && header.startsWith('\xff\xd8\xff');
}

export const chatImageUrl = (image: ChatImage) => `data:${image.mimeType};base64,${image.data}`;

export function readChatImagePart(part: unknown): ChatImage | undefined {
  if (!part || typeof part !== 'object') return;
  const { type, image_url } = part as { type?: string; image_url?: { url?: unknown } };
  const url = image_url?.url;
  if (type !== 'image_url' || typeof url !== 'string') return;
  const comma = url.indexOf(',');
  const prefix = url.slice(0, comma);
  if (prefix !== 'data:image/png;base64' && prefix !== 'data:image/jpeg;base64') return;
  const image = { mimeType: prefix.slice(5, -7), data: url.slice(comma + 1) };
  return isChatImage(image) ? image : undefined;
}

const DEEPSEEK_IMAGE_MODELS = new Set(['deepseek-flash', 'deepseek-v4-flash', 'deepseek-v4-flash-vision-exp']);

/** Only infer image input for a documented model on its official API. */
export function supportsCompatibleImageInput(baseURL: string, model: string): boolean {
  if (!DEEPSEEK_IMAGE_MODELS.has(model)) return false;
  try {
    const url = new URL(baseURL);
    return url.origin === 'https://api.deepseek.com' && ['/', '/v1', '/v1/'].includes(url.pathname)
      && !url.username && !url.password && !url.search && !url.hash;
  } catch { return false; }
}
