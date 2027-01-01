import { defineCollection, z } from 'astro:content';
import { glob } from 'astro/loaders';
import { docsSchema } from '@astrojs/starlight/schema';

export const collections = {
  docs: defineCollection({
    loader: glob({
      base: '../',
      pattern: [
        '**/*.md',
        '!_site/**',
        '!README.md',
        '!AGENTS.md',
        '!**/_assets/**',
        '!.github/**',
        '!**/node_modules/**',
      ],
    }),
    schema: (context) =>
      docsSchema({
        extend: z.object({
          date: z.coerce.date().optional(),
          lastVerified: z.coerce.date().optional(),
          tags: z.array(z.string()).optional(),
          isDraft: z.boolean().optional(),
        }),
      })(context).transform((data) => ({
        ...data,
        isDraft: Boolean(data.draft || data.isDraft),
        // Keep draft pages built & browsable in production; Head.astro adds
        // `noindex, nofollow` and @astrojs/sitemap excludes them.
        draft: false,
      })),
  }),
};
