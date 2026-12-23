import { conversationModes, type ConversationMode } from './conversation-policy.js';

export const palettes = {
  Foundry: { canvas: '#151617', surface: '#1d1f20', inset: '#242628', accent: '#e5b982' },
  Yarrow: { canvas: '#14171b', surface: '#1a1e24', inset: '#222830', accent: '#b8cdf2' },
  Oxide: { canvas: '#191615', surface: '#211d1b', inset: '#292421', accent: '#efb3a0' },
};
export type Palette = typeof palettes.Foundry;
export type Appearance = { title: string; theme: keyof typeof palettes | 'Custom'; custom: Palette; conversation: ConversationMode };
export const defaultAppearance: Appearance = { title: 'Eregion Software Factory', theme: 'Foundry', custom: palettes.Foundry, conversation: 'Focused' };
export const ink = '#edefe8';
const foregrounds = [ink, '#bac0b8', '#efb660', '#a0cec1', '#a6c995', '#faa798'];
const hex = (value: unknown): value is string => typeof value === 'string' && /^#[0-9a-f]{6}$/i.test(value);
function luminance(hex: string) {
  return [0.2126, 0.7152, 0.0722].reduce((sum, weight, i) => {
    const v = Number.parseInt(hex.slice(1 + 2 * i, 3 + 2 * i), 16) / 255;
    return sum + weight * (v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4);
  }, 0);
}
function contrast(a: string, b: string) {
  const [low, high] = [luminance(a), luminance(b)].sort((x, y) => x - y);
  return (high + 0.05) / (low + 0.05);
}
export const accentInk = (accent: string) => contrast(accent, '#101010') >= 4.5 ? '#101010' : '#ffffff';
export function validPalette(input: unknown): input is Palette {
  if (!input || typeof input !== 'object') return false;
  const { canvas, surface, inset, accent } = input as Palette;
  return hex(canvas) && hex(surface) && hex(inset) && hex(accent) && [canvas, surface, inset].every((color) =>
    luminance(color) < 0.18 && foregrounds.every((fg) => contrast(color, fg) >= 4.5) && contrast(color, accent) >= 4.5);
}
export function parseAppearance(raw: unknown): Appearance {
  const input = raw as Partial<Appearance> | undefined;
  if (typeof input?.title !== 'string' || !input.title.trim() || input.title.trim().length > 80 || /[\x00-\x1f]/.test(input.title) ||
    !input.theme || (input.theme !== 'Custom' && !Object.hasOwn(palettes, input.theme)) || !input.conversation || !conversationModes.includes(input.conversation) ||
    !validPalette(input.custom)) throw new TypeError('Choose a project title and a dark palette with readable colours (4.5:1 contrast).');
  const { canvas, surface, inset, accent } = input.custom;
  return { title: input.title.trim(), theme: input.theme, conversation: input.conversation, custom: { canvas, surface, inset, accent } };
}