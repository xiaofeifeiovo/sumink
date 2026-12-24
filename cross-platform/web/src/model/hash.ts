/**
 * Synchronous 64-bit content digest (cyrb53-style mixing over UTF-16 code units, prefixed with the
 * length). Tells whether a file on disk still holds the text Sumink last read or wrote; it is not a
 * cryptographic hash, and unlike Web Crypto it also works on insecure origins.
 */
export function textDigest(text: string): string {
  let h1 = 0xdeadbeef;
  let h2 = 0x41c6ce57;
  for (let i = 0; i < text.length; i++) {
    const unit = text.charCodeAt(i);
    h1 = Math.imul(h1 ^ unit, 2654435761);
    h2 = Math.imul(h2 ^ unit, 1597334677);
  }
  h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909);
  h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909);
  const hex = (n: number) => (n >>> 0).toString(16).padStart(8, '0');
  return `${text.length.toString(16)}-${hex(h2)}${hex(h1)}`;
}
