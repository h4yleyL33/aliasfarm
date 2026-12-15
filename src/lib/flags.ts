/**
 * Kill switch. Sumber sebenarnya adalah tabel `settings` (Fase 1).
 * Selama Fase 0 belum ada tabel, nilainya dibaca dari var/secret kerja.
 */
export function isOn(value: string | undefined): boolean {
  if (!value) return false;
  const normalized = value.trim().toLowerCase();
  return normalized === '1' || normalized === 'true' || normalized === 'on';
}

export function boolString(value: boolean): string {
  return value ? '1' : '0';
}