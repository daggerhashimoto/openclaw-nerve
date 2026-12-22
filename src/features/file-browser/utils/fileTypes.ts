const IMAGE_EXTENSIONS = new Set([
  '.png', '.jpg', '.jpeg', '.gif', '.webp', '.avif', '.svg', '.ico',
]);

const MARKDOWN_EXTENSIONS = new Set(['.md', '.markdown']);

const PDF_EXTENSIONS = new Set(['.pdf']);

const VIDEO_EXTENSIONS = new Set(['.mp4', '.m4v', '.mov', '.webm', '.ogv', '.mkv']);

const AUDIO_EXTENSIONS = new Set([
  '.mp3', '.m4a', '.aac', '.wav', '.flac', '.ogg', '.oga', '.opus', '.weba',
]);

function fileExtension(name: string): string {
  return name.includes('.') ? '.' + name.split('.').pop()!.toLowerCase() : '';
}

/** Check if a filename is a supported image type. */
export function isImageFile(name: string): boolean {
  return IMAGE_EXTENSIONS.has(fileExtension(name));
}

/** Check if a filename should open in the markdown document view. */
export function isMarkdownFile(name: string): boolean {
  return MARKDOWN_EXTENSIONS.has(fileExtension(name));
}

/** Check if a filename is a PDF file. */
export function isPdfFile(name: string): boolean {
  return PDF_EXTENSIONS.has(fileExtension(name));
}

/** Check if a filename opens in the video player. */
export function isVideoFile(name: string): boolean {
  return VIDEO_EXTENSIONS.has(fileExtension(name));
}

/** Check if a filename opens in the audio player. */
export function isAudioFile(name: string): boolean {
  return AUDIO_EXTENSIONS.has(fileExtension(name));
}

/**
 * Check if a filename opens in a viewer that loads the file itself from
 * /api/files/raw (images, PDFs, video, audio) rather than as text.
 */
export function isRawAssetFile(name: string): boolean {
  return isImageFile(name) || isPdfFile(name) || isVideoFile(name) || isAudioFile(name);
}

/** Whether an entry of the workspace opens in a tab: a text file, or one with a viewer of its own. */
export function opensInEditor(entry: { name: string; type: 'file' | 'directory'; binary?: boolean }): boolean {
  return entry.type === 'file' && (!entry.binary || isRawAssetFile(entry.name));
}
