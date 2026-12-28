// Money is kept in integer cents everywhere.

export function toCents(amount) {
  return Math.round(amount * 100);
}

// formatCents(123456) -> "1.234,56 TL"
export function formatCents(cents) {
  const sign = cents < 0 ? '-' : '';
  const abs = Math.abs(cents);
  const whole = Math.floor(abs / 100).toString().replace(/\B(?=(\d{3})+(?!\d))/g, '.');
  const frac = String(abs % 100);
  return `${sign}${whole},${frac} TL`;
}
