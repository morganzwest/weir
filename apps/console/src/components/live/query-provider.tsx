'use client';

// TanStack Query for the console's client components (CONVENTIONS §6). Server components render
// the first data; client queries refresh it, and useLiveTopic() keeps them current (D-90).

import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { type ReactNode, useState } from 'react';

export function QueryProvider({ children }: { children: ReactNode }) {
  const [client] = useState(
    () =>
      new QueryClient({
        defaultOptions: {
          queries: {
            // Live topics invalidate what changed; no need to refetch on every mount.
            staleTime: 30_000,
            retry: 2,
            refetchOnWindowFocus: true,
          },
        },
      }),
  );
  return <QueryClientProvider client={client}>{children}</QueryClientProvider>;
}
