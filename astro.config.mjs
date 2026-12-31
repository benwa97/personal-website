// @ts-check

import mdx from '@astrojs/mdx';
import sitemap from '@astrojs/sitemap';
import { defineConfig } from 'astro/config';

// https://astro.build/config
export default defineConfig({
	site: 'https://benwa.dev',
	output: 'static',
	integrations: [mdx(), sitemap({ filter: (page) => !page.endsWith('/reservoir/display/') })],
});
