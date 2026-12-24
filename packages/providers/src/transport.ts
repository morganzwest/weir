// The injectable HTTP transport every adapter sends through (D-118). Its shape is `fetch`'s, so
// the global fetch is the production transport and tests replay recorded wire fixtures through a
// function of the same type. Adapters always pass `redirect: 'error'` and a signal.

export type Transport = (url: string, init: RequestInit) => Promise<Response>;

/** The global fetch (Node 22 undici). */
export const fetchTransport: Transport = (url, init) => fetch(url, init);
