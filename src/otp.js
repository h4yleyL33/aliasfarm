const CODE_PATTERNS = [
  /(?:code|otp|kode|verification|verifikasi|pin)[^0-9A-Za-z]{0,15}([0-9]{4,8})/i,
  /(?:code|otp|kode|verification|verifikasi|pin)[^0-9A-Za-z]{0,15}([A-Z0-9]{4,8})\b/,
  /\b([0-9]{6})\b/,
  /\b([0-9]{4,5})\b/,
];

const LINK_PATTERNS = [
  /(https?:\/\/[^\s"'<>)]*(?:verif|confirm|activate|magic|auth|token|signup|sign-in)[^\s"'<>)]*)/i,
  /(https?:\/\/[^\s"'<>)]+)/i,
];

const NOISE = /(unsubscribe|privacy|terms|twitter|facebook|instagram|linkedin|app store|google play)/i;

/** Ambil kode OTP paling masuk akal dari subjek + body email. */
export function extractOtp(text) {
  if (!text) return null;
  const cleaned = String(text)
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;|&#160;/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/\s+/g, ' ');
  for (const pattern of CODE_PATTERNS) {
    const hit = cleaned.match(pattern);
    if (hit?.[1]) return hit[1];
  }
  return null;
}

/** Ambil link verifikasi/magic-link pertama yang bukan link sampah. */
export function extractLink(text) {
  if (!text) return null;
  const cleaned = String(text).replace(/<[^>]+>/g, ' ');
  for (const pattern of LINK_PATTERNS) {
    for (const hit of cleaned.matchAll(new RegExp(pattern, 'gi'))) {
      const url = hit[1];
      if (!NOISE.test(url)) return url.replace(/[.,;]+$/, '');
    }
  }
  return null;
}

export function normalizeOtpBody(subject, body) {
  return `${subject ?? ''}\n${body ?? ''}`;
}
