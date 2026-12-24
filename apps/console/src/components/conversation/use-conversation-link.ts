'use client';

// D-317: links that open the conversation drawer over the current page (`?conversation=<id>`).

import { usePathname, useSearchParams } from 'next/navigation';
import { useCallback } from 'react';
import { conversationHref } from '../../lib/conversation/drawer';

/** The current page's address with the drawer open on a conversation. */
export function useConversationLink(): (conversationId: string) => string {
  const pathname = usePathname();
  const search = useSearchParams();
  const query = search.toString();
  return useCallback((id: string) => conversationHref(pathname, query, id), [pathname, query]);
}
