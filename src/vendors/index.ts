// The vendor registry. To add a vendor: add one file in this folder and one line here.
import type { VendorAdapter } from '../types.ts';
import { anthropic } from './anthropic.ts';
import { fireworks } from './fireworks.ts';
import { openai } from './openai.ts';
import { openrouter } from './openrouter.ts';
import { xai } from './xai.ts';

export const VENDORS: VendorAdapter[] = [openrouter, anthropic, openai, fireworks, xai];

