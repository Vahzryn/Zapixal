import { isSupportedImageFile } from './utils';

/**
 * Zero-Copy File I/O & Universal Direct Download System
 */

// Active Object URL registry with safe lifecycle management
const activeObjectUrls = new Set<string>();

/**
 * Registers an Object URL to be revoked after a generous window (default 60s).
 * This prevents memory leaks while ensuring mobile download managers, slow
 * storage subsystems, and desktop 'Save As' file dialogs have sufficient time
 * to complete reading the blob before it is freed from memory.
 */
function registerObjectUrlForRevocation(url: string, maxLifetimeMs = 60000) {
  if (typeof window === 'undefined' || !url.startsWith('blob:')) return;
  
  activeObjectUrls.add(url);
  setTimeout(() => {
    if (activeObjectUrls.has(url)) {
      activeObjectUrls.delete(url);
      try {
        URL.revokeObjectURL(url);
      } catch {
        // Ignore revocation errors if already freed
      }
    }
  }, maxLifetimeMs);
}

// Global cleanup: revoke all pending download URLs when the window unloads
if (typeof window !== 'undefined') {
  window.addEventListener('beforeunload', () => {
    activeObjectUrls.forEach((url) => {
      try {
        URL.revokeObjectURL(url);
      } catch {
        // Ignore
      }
    });
    activeObjectUrls.clear();
  });
}

/**
 * Sanitizes a filename for cross-platform download reliability.
 * Removes path traversal characters, illegal control characters, and reserved symbols.
 */
export function sanitizeDownloadFilename(filename: string, fallback = 'download'): string {
  if (!filename || typeof filename !== 'string') return fallback;

  // Strip illegal path characters and null/control codes
  let clean = filename
    .replace(/[\/\\]/g, '_')
    .replace(/[<>:"|?*\x00-\x1F]/g, '')
    .trim();

  // Guard against dot-only or empty names
  if (!clean || clean === '.' || clean === '..') {
    return fallback;
  }

  // Guard against leading dots (hidden files on Unix/macOS)
  if (clean.startsWith('.')) {
    clean = `file${clean}`;
  }

  return clean;
}

/**
 * Universally triggers a file download from a URL across all supported browsers.
 *
 * Cross-platform reliability guarantees:
 * - Appends anchor to DOM (strictly required by Firefox and some WebKit builds for programmatic clicks).
 * - Uses position: fixed; top: -9999px instead of display: none (prevents click event cancellation in Mobile Safari).
 * - Sets rel="noopener" and target="_self" (prevents opening unwanted blank tabs on iOS Safari).
 * - Dispatches a MouseEvent with fallback to .click() (ensures gesture token propagation).
 * - Cleans up anchor node after dispatch.
 */
export function downloadUrl(url: string, filename: string): void {
  if (typeof document === 'undefined' || !url) return;

  const cleanName = sanitizeDownloadFilename(filename);
  const a = document.createElement('a');
  a.href = url;
  a.download = cleanName;
  a.rel = 'noopener';
  a.target = '_self';

  // Mount in DOM invisibly without layout interference
  a.style.position = 'fixed';
  a.style.top = '-9999px';
  a.style.left = '-9999px';
  a.style.opacity = '0';
  a.style.pointerEvents = 'none';
  a.setAttribute('aria-hidden', 'true');

  document.body.appendChild(a);

  try {
    const clickEvent = new MouseEvent('click', {
      bubbles: true,
      cancelable: true,
      view: window,
    });
    a.dispatchEvent(clickEvent);
  } catch {
    a.click();
  }

  // Clean up the DOM element after dispatch completes
  setTimeout(() => {
    if (a.parentNode) {
      a.parentNode.removeChild(a);
    }
  }, 100);
}

/**
 * Universally downloads a Blob across desktop and mobile browsers.
 * Creates an Object URL, schedules it for safe lifecycle revocation after 60s,
 * and initiates the download using standard anchor click dispatching.
 */
export function downloadBlob(blob: Blob, filename: string): void {
  if (typeof window === 'undefined' || !blob) return;

  const url = URL.createObjectURL(blob);
  registerObjectUrlForRevocation(url, 60000);
  downloadUrl(url, filename);
}

/**
 * Parses a data URL into a Blob safely, supporting both Base64 and percent-encoded payloads.
 * Returns null for malformed data URLs.
 */
function parseDataUrlToBlob(dataUrl: string): Blob | null {
  if (!dataUrl || typeof dataUrl !== 'string') return null;

  const trimmed = dataUrl.trim();
  const commaIndex = trimmed.indexOf(',');
  if (commaIndex === -1) return null;

  const header = trimmed.slice(0, commaIndex);
  const rawData = trimmed.slice(commaIndex + 1);

  if (!/^data:/i.test(header)) return null;

  const meta = header.slice(5);
  const metaParts = meta.split(';').map((part) => part.trim());
  const rawMime = metaParts[0] || '';
  const mime = /^[a-z0-9!#$&^_.+-]+\/[a-z0-9!#$&^_.+-]+$/i.test(rawMime)
    ? rawMime.toLowerCase()
    : 'application/octet-stream';

  const isBase64 = metaParts.slice(1).some((part) => part.toLowerCase() === 'base64');

  try {
    if (isBase64) {
      const normalizedBase64 = rawData.replace(/\s+/g, '');
      const binary = atob(normalizedBase64);
      const bytes = new Uint8Array(binary.length);
      for (let i = 0; i < binary.length; i++) {
        bytes[i] = binary.charCodeAt(i);
      }
      return new Blob([bytes], { type: mime });
    }

    const decodedText = decodeURIComponent(rawData);
    const utf8Bytes = new TextEncoder().encode(decodedText);
    return new Blob([utf8Bytes], { type: mime });
  } catch {
    return null;
  }
}

/**
 * Converts a data URL (Base64 or percent-encoded) to a Blob and downloads it via downloadBlob.
 * Solves iOS Safari's refusal to download `data:` URI links directly.
 */
export function downloadDataUrl(dataUrl: string, filename: string): void {
  const blob = parseDataUrlToBlob(dataUrl);
  if (!blob) {
    console.warn('Invalid or malformed data URL skipped during download.');
    return;
  }

  downloadBlob(blob, filename);
}

/**
 * Strategy B: Native File System Access API
 * Streams output directly to user's hard drive without holding in RAM.
 */
export async function saveFileDirectly(blob: Blob, defaultName: string) {
  if ('showSaveFilePicker' in window) {
    try {
      const handle = await (window as any).showSaveFilePicker({
        suggestedName: defaultName,
        types: [{
          description: 'Images',
          accept: { [blob.type]: [`.${defaultName.split('.').pop()}`] },
        }],
      });
      
      const writable = await handle.createWritable();
      await writable.write(blob);
      await writable.close();
      return true;
    } catch (err) {
      if ((err as Error).name !== 'AbortError') {
        console.error('File System API Error:', err);
      }
      // Fallback
      return false;
    }
  }
  return false;
}

/**
 * Strategy C: Native Directory Picker Streaming
 * Streams multiple files directly to a selected output directory using File System Access API.
 */
export async function saveFilesToDirectory(
  items: Array<{ blob?: Blob; name?: string; file?: { name: string } }>,
  getFileName?: (item: any, index: number) => string
): Promise<{ success: boolean; writtenCount: number; canceled?: boolean }> {
  if (typeof window === 'undefined' || !('showDirectoryPicker' in window)) {
    return { success: false, writtenCount: 0 };
  }

  try {
    const dirHandle = await (window as any).showDirectoryPicker({ mode: 'readwrite' });
    let writtenCount = 0;
    const usedNames = new Set<string>();

    for (let i = 0; i < items.length; i++) {
      const item = items[i];
      if (!item.blob) continue;

      let fileName = getFileName
        ? getFileName(item, i)
        : (item.name || item.file?.name || `converted_${i + 1}`);

      if (usedNames.has(fileName)) {
        const dotIdx = fileName.lastIndexOf('.');
        const namePart = dotIdx >= 0 ? fileName.substring(0, dotIdx) : fileName;
        const extPart = dotIdx >= 0 ? fileName.substring(dotIdx) : '';
        let counter = 1;
        while (usedNames.has(`${namePart}_${counter}${extPart}`)) {
          counter++;
        }
        fileName = `${namePart}_${counter}${extPart}`;
      }
      usedNames.add(fileName);

      try {
        const fileHandle = await dirHandle.getFileHandle(fileName, { create: true });
        const writable = await fileHandle.createWritable();
        await writable.write(item.blob);
        await writable.close();
        writtenCount++;
      } catch (fileErr) {
        console.error(`Failed writing file ${fileName} to directory:`, fileErr);
      }
    }

    return { success: true, writtenCount };
  } catch (err: any) {
    if (err?.name === 'AbortError') {
      return { success: false, writtenCount: 0, canceled: true };
    }
    console.error('Directory Picker Error:', err);
    return { success: false, writtenCount: 0 };
  }
}

/**
 * Setup Global Clipboard Paste Listener
 */
export function setupClipboardPasteListener(onFilesPasted: (files: File[]) => void) {
  const handler = (e: ClipboardEvent) => {
    if (e.clipboardData && e.clipboardData.files.length > 0) {
      e.preventDefault();
      const files = Array.from(e.clipboardData.files);
      // Filter for images only (including HEIC/HEIF)
      const imageFiles = files.filter(isSupportedImageFile);
      if (imageFiles.length > 0) {
        onFilesPasted(imageFiles);
      }
    }
  };
  
  window.addEventListener('paste', handler);
  return () => window.removeEventListener('paste', handler);
}
