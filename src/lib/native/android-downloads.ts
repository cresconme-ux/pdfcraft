/**
 * Android (Capacitor WebView) download support.
 *
 * Android WebViews ignore `<a download href="blob:…">`, which is how every tool
 * hands its result to the user. When the app runs inside the Android shell we
 * intercept those clicks, write the file to Documents/CivMEP PDF and offer to
 * share/open it. In browsers and on desktop this module does nothing.
 */

export const ANDROID_SAVE_FOLDER = 'CivMEP PDF';
const CHUNK_BYTES = 3 * 256 * 1024; // multiple of 3 so base64 chunks concatenate cleanly

interface CapacitorGlobal {
  isNativePlatform?: () => boolean;
  getPlatform?: () => string;
}

export function isNativeAndroid(): boolean {
  if (typeof window === 'undefined') return false;
  const cap = (window as unknown as { Capacitor?: CapacitorGlobal }).Capacitor;
  return !!cap?.isNativePlatform?.() && cap.getPlatform?.() === 'android';
}

/** Strip path separators and characters Android file systems reject. */
export function sanitizeFileName(name: string): string {
  const cleaned = (name || '')
    .replace(/[\\/:*?"<>|\u0000-\u001f]/g, '_')
    .replace(/^\.+/, '')
    .trim();
  return cleaned || 'download.bin';
}

/** `report.pdf` → `report (2).pdf` when the name is already taken. */
export function uniqueFileName(name: string, taken: (candidate: string) => boolean): string {
  if (!taken(name)) return name;
  const dot = name.lastIndexOf('.');
  const base = dot > 0 ? name.slice(0, dot) : name;
  const ext = dot > 0 ? name.slice(dot) : '';
  for (let i = 2; i < 10000; i++) {
    const candidate = `${base} (${i})${ext}`;
    if (!taken(candidate)) return candidate;
  }
  return `${base} (${Date.now()})${ext}`;
}

export function bytesToBase64(bytes: Uint8Array): string {
  let binary = '';
  const step = 0x8000;
  for (let i = 0; i < bytes.length; i += step) {
    binary += String.fromCharCode(...bytes.subarray(i, i + step));
  }
  return btoa(binary);
}

export interface SavedFile {
  name: string;
  uri: string;
  location: string;
}

/** Write a blob to Documents/CivMEP PDF (falling back to the app cache). */
export async function saveBlobOnAndroid(blob: Blob, suggestedName: string): Promise<SavedFile> {
  const { Filesystem, Directory } = await import('@capacitor/filesystem');
  const bytes = new Uint8Array(await blob.arrayBuffer());
  const safeName = sanitizeFileName(suggestedName);

  const write = async (directory: typeof Directory[keyof typeof Directory], folder: string) => {
    let existing: string[] = [];
    try {
      await Filesystem.mkdir({ path: folder, directory, recursive: true });
    } catch {
      // already exists
    }
    try {
      const listing = await Filesystem.readdir({ path: folder, directory });
      existing = listing.files.map((f) => f.name);
    } catch {
      existing = [];
    }
    const name = uniqueFileName(safeName, (c) => existing.includes(c));
    const path = `${folder}/${name}`;
    const first = bytes.subarray(0, CHUNK_BYTES);
    const result = await Filesystem.writeFile({ path, directory, data: bytesToBase64(first), recursive: true });
    for (let offset = CHUNK_BYTES; offset < bytes.length; offset += CHUNK_BYTES) {
      await Filesystem.appendFile({
        path,
        directory,
        data: bytesToBase64(bytes.subarray(offset, offset + CHUNK_BYTES)),
      });
    }
    return { name, uri: result.uri };
  };

  try {
    const saved = await write(Directory.Documents, ANDROID_SAVE_FOLDER);
    return { ...saved, location: `Documents/${ANDROID_SAVE_FOLDER}` };
  } catch {
    const saved = await write(Directory.Cache, ANDROID_SAVE_FOLDER);
    return { ...saved, location: 'app cache' };
  }
}

export async function shareSavedFile(file: SavedFile): Promise<void> {
  const { Share } = await import('@capacitor/share');
  await Share.share({ title: file.name, files: [file.uri] });
}

type SavedListener = (file: SavedFile | null, error?: unknown) => void;

function findDownloadAnchor(target: EventTarget | null): HTMLAnchorElement | null {
  let node = target as Node | null;
  while (node) {
    if (node instanceof HTMLAnchorElement && node.hasAttribute('download') && node.href) return node;
    node = node.parentNode;
  }
  return null;
}

/**
 * Route every `<a download>` click (user clicks and programmatic `.click()`)
 * through the Android file system. Returns an uninstall function.
 */
export function installAndroidDownloadInterceptor(onSaved: SavedListener): () => void {
  if (!isNativeAndroid()) return () => {};

  const handle = async (anchor: HTMLAnchorElement) => {
    try {
      const response = await fetch(anchor.href);
      const blob = await response.blob();
      const name = anchor.getAttribute('download') || anchor.href.split('/').pop() || 'download.bin';
      onSaved(await saveBlobOnAndroid(blob, name));
    } catch (error) {
      onSaved(null, error);
    }
  };

  const shouldIntercept = (anchor: HTMLAnchorElement) =>
    /^(blob:|data:)/i.test(anchor.href) || anchor.origin === window.location.origin;

  const onClick = (event: MouseEvent) => {
    const anchor = findDownloadAnchor(event.target);
    if (!anchor || !shouldIntercept(anchor)) return;
    event.preventDefault();
    event.stopPropagation();
    void handle(anchor);
  };
  document.addEventListener('click', onClick, true);

  // Detached anchors (`a.click()` without appending to the document) never
  // reach the document listener, so patch the method as well.
  const proto = HTMLAnchorElement.prototype;
  const originalClick = proto.click;
  proto.click = function patchedClick(this: HTMLAnchorElement) {
    if (this.hasAttribute('download') && this.href && shouldIntercept(this) && !this.isConnected) {
      void handle(this);
      return;
    }
    originalClick.call(this);
  };

  return () => {
    document.removeEventListener('click', onClick, true);
    proto.click = originalClick;
  };
}
