'use client';

import { useEffect, useState } from 'react';
import {
  installAndroidDownloadInterceptor,
  isNativeAndroid,
  shareSavedFile,
  type SavedFile,
} from '@/lib/native/android-downloads';

/**
 * Mounted once in the locale layout. Inside the Android app it saves every
 * downloaded result to Documents/CivMEP PDF and shows a toast with a Share
 * button. Renders nothing anywhere else.
 */
export function NativeShell() {
  const [saved, setSaved] = useState<SavedFile | null>(null);
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    if (!isNativeAndroid()) return;
    document.documentElement.classList.add('native-android');
    let timer: ReturnType<typeof setTimeout> | undefined;
    const uninstall = installAndroidDownloadInterceptor((file, error) => {
      if (timer) clearTimeout(timer);
      setSaved(file);
      setFailed(!file);
      if (error) console.error('Saving file failed', error);
      timer = setTimeout(() => {
        setSaved(null);
        setFailed(false);
      }, 9000);
    });
    return () => {
      if (timer) clearTimeout(timer);
      uninstall();
    };
  }, []);

  if (!saved && !failed) return null;

  return (
    <div
      role="status"
      className="fixed inset-x-3 bottom-4 z-[1000] mx-auto flex max-w-md items-center gap-3 rounded-xl border border-[hsl(var(--color-border))] bg-[hsl(var(--color-card))] px-4 py-3 text-sm text-[hsl(var(--color-foreground))] shadow-lg"
    >
      <div className="min-w-0 flex-1">
        {saved ? (
          <>
            <div className="truncate font-semibold">{saved.name}</div>
            <div className="truncate text-xs text-[hsl(var(--color-muted-foreground))]">Saved to {saved.location}</div>
          </>
        ) : (
          <div className="font-semibold text-red-600">Could not save the file.</div>
        )}
      </div>
      {saved && (
        <button
          type="button"
          onClick={() => void shareSavedFile(saved).catch(() => undefined)}
          className="shrink-0 rounded-lg bg-[hsl(var(--color-primary))] px-3 py-2 font-semibold text-[hsl(var(--color-primary-foreground))]"
        >
          Share / Open
        </button>
      )}
    </div>
  );
}

export default NativeShell;
