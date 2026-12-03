import { parsePhoneNumberFromString } from 'libphonenumber-js';

export type NormalizedPhone = { e164: string; digits: string; jid: string };

export class PhoneError extends Error {}

/**
 * Accepts an international number such as "+8801712345678", "8801712345678" or
 * "00880 1712-345678". Local formats ("01712345678") are rejected because the country
 * cannot be known.
 */
export function normalizePhone(input: unknown): NormalizedPhone {
  if (typeof input !== 'string') throw new PhoneError('`to` must be a string');
  let v = input.trim().replace(/[\s\-().]/g, '');
  if (v.startsWith('00')) v = '+' + v.slice(2);
  if (!/^\+?\d{8,15}$/.test(v)) {
    throw new PhoneError('`to` must be an international phone number with country code, e.g. +8801712345678');
  }
  const digits = v.replace(/^\+/, '');
  if (digits.startsWith('0')) {
    throw new PhoneError('`to` must start with the country code (e.g. 880...), not a leading 0');
  }
  const parsed = parsePhoneNumberFromString('+' + digits);
  if (!parsed || !parsed.isValid()) {
    throw new PhoneError('`to` is not a valid phone number for its country code');
  }
  const e164 = parsed.number; // +8801712345678
  const d = e164.slice(1);
  return { e164, digits: d, jid: `${d}@s.whatsapp.net` };
}
