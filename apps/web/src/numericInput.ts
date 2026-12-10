export function normalizeNumber(value: string): string {
  return value.replace(/^(-?)0+(?=\d)/, "$1");
}

export function validInteger(value: string, min: number, max = Number.MAX_SAFE_INTEGER): boolean {
  return /^-?\d+$/.test(value) && Number.isSafeInteger(Number(value))
    && Number(value) >= min && Number(value) <= max;
}
