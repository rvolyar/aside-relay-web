export const ATTACHMENT_ACCEPT = [
  'image/jpeg', 'image/png', 'image/gif', 'image/webp', 'image/avif', 'image/heic', 'image/heif',
  'application/pdf', 'application/rtf', 'text/*',
  'audio/mpeg', 'audio/mp4', 'audio/wav', 'audio/flac', 'audio/ogg',
  'video/mp4', 'video/quicktime', 'video/webm', 'video/x-msvideo', 'video/ogg',
  'heic', 'heif', 'pdf', 'rtf', 'docx', 'xlsx', 'pptx', 'odt', 'ods', 'odp',
  'mp3', 'm4a', 'wav', 'flac', 'ogg', 'oga', 'opus', 'ogv', 'avi', 'mp4', 'm4v', 'mov', 'webm',
  'c', 'cc', 'conf', 'cpp', 'css', 'csv', 'go', 'h', 'hpp', 'html', 'ini', 'java', 'js', 'json',
  'jsx', 'kt', 'log', 'md', 'mjs', 'py', 'rb', 'rs', 'sh', 'sql', 'svg', 'toml', 'ts', 'tsx',
  'txt', 'xml', 'yaml', 'yml',
].map(type => type.includes('/') ? type : '.' + type).join(',');

export function hasFileItems(transfer: DataTransfer) {
  return Array.from(transfer.types).includes('Files')
    || Array.from(transfer.items).some(item => item.kind === 'file');
}

export function readTransferFiles(transfer: DataTransfer): File[] {
  const files = Array.from(transfer.files);
  const mirroredItems = new Map<string, number>();
  // Some browser paste events expose the same file through both collections.
  for (const file of files) {
    const key = transferFileKey(file);
    mirroredItems.set(key, (mirroredItems.get(key) ?? 0) + 1);
  }
  for (const item of Array.from(transfer.items)) {
    if (item.kind !== 'file') continue;
    const file = item.getAsFile();
    if (!file) continue;
    const key = transferFileKey(file);
    const remaining = mirroredItems.get(key) ?? 0;
    if (remaining) mirroredItems.set(key, remaining - 1);
    else files.push(file);
  }
  return files;
}

function transferFileKey(file: File) {
  return JSON.stringify([file.name, file.size, file.type, file.lastModified]);
}

export function deduplicateClipboardImages(files: File[]): File[] | Promise<File[]> {
  const imageSizes = new Set<number>();
  const repeatedSizes = new Set<number>();
  for (const file of files) {
    if (!isImage(file)) continue;
    if (imageSizes.has(file.size)) repeatedSizes.add(file.size);
    imageSizes.add(file.size);
  }
  return repeatedSizes.size ? deduplicateByContent(files, repeatedSizes) : files;
}

function isImage(file: File) {
  return file.type.startsWith('image/')
    || (!file.type && /\.(?:avif|gif|heic|heif|jpe?g|png|webp)$/i.test(file.name));
}

async function deduplicateByContent(files: File[], repeatedSizes: ReadonlySet<number>) {
  const images = new Set<string>();
  const distinct: File[] = [];
  for (const file of files) {
    if (isImage(file) && repeatedSizes.has(file.size)) {
      // Clipboard views can wrap identical bytes with different file metadata.
      try {
        const digest = await crypto.subtle.digest('SHA-256', await file.arrayBuffer());
        const key = new Uint8Array(digest).join(',');
        if (images.has(key)) continue;
        images.add(key);
      } catch { /* Keep files that cannot be compared and let upload handle them. */ }
    }
    distinct.push(file);
  }
  return distinct;
}

export function hasLocalFileReference(transfer: DataTransfer) {
  const uriList = transfer.getData('text/uri-list').split(/\r?\n/);
  const uris = uriList.map(uri => uri.trim()).filter(uri => uri && !uri.startsWith('#'));
  return uris.some(uri => /^file:/i.test(uri))
    || /^file:\/\/\S+$/i.test(transfer.getData('text/plain').trim());
}
