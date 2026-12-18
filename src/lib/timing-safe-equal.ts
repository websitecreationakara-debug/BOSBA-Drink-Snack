// Constant-time string comparison for bearer-token / API-key checks. A plain
// `===` bails out at the first differing byte, which leaks (via response
// timing) how many leading characters of a guess were correct; this always
// walks every byte of both inputs so a wrong guess takes the same time
// regardless of where it diverges. Lengths differing short-circuits, which
// only leaks length — token length isn't secret.
export function timingSafeEqual(a: string, b: string): boolean {
  const enc = new TextEncoder();
  const aBytes = enc.encode(a);
  const bBytes = enc.encode(b);
  if (aBytes.length !== bBytes.length) return false;
  let diff = 0;
  for (let i = 0; i < aBytes.length; i++) {
    diff |= aBytes[i] ^ bBytes[i];
  }
  return diff === 0;
}
