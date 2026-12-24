'use client';

// Rows that follow live data without moving under the reader (CONVENTIONS §10.2): rows not seen
// before flash once; while the pointer or focus is in the table, rows keep their order and values
// update in place, and new rows wait until the reader leaves.

import { useCallback, useEffect, useRef, useState } from 'react';

export interface HeldRow<T> {
  item: T;
  fresh: boolean;
}

export function useHeldRows<T>(latest: readonly T[], idOf: (item: T) => string) {
  const seen = useRef(new Set(latest.map(idOf)));
  const reading = useRef({ pointer: false, focus: false });
  const [readingNow, setReadingNow] = useState(false);
  const [rows, setRows] = useState<HeldRow<T>[]>(() =>
    latest.map((item) => ({ item, fresh: false })),
  );
  const idRef = useRef(idOf);
  idRef.current = idOf;

  useEffect(() => {
    const id = idRef.current;
    const byId = new Map(latest.map((item) => [id(item), item]));
    setRows((current) => {
      if (readingNow) {
        return current.flatMap((row) => {
          const next = byId.get(id(row.item));
          return next ? [{ item: next, fresh: row.fresh }] : [];
        });
      }
      const next = latest.map((item) => ({ item, fresh: !seen.current.has(id(item)) }));
      for (const item of latest) seen.current.add(id(item));
      return next;
    });
  }, [latest, readingNow]);

  const setReading = useCallback((part: 'pointer' | 'focus', value: boolean) => {
    reading.current[part] = value;
    setReadingNow(reading.current.pointer || reading.current.focus);
  }, []);

  return { rows, setReading };
}
